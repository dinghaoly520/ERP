import asyncio
import base64
import contextlib
import io
import logging
import os
import re
import sys
import time
import unittest
import zlib
from collections import Counter
from pathlib import Path
from typing import get_args
from unittest.mock import patch

import httpx
import pymupdf
from PIL import Image

sys.path.insert(0, str(Path(__file__).parent))

import online_ocr  # noqa: E402
from online_ocr import (  # noqa: E402
    DEFAULT_DEGRADED_CONCURRENCY,
    DEFAULT_FULL_CONCURRENCY,
    DEFAULT_RECOVER_MS,
    DegradeState,
    OnlineOcrClient,
    REMEDIATE_MAX_CONCURRENCY,
    REMEDIATE_PNG_DPI,
    REPEAT_MIN_LEN,
    find_repeat_loop_start,
    remediate_length_page,
    split_shards,
    strip_layout_markup,
    trim_repeat_loop,
)


def setUpModule():
    # 全目录跑时别的测试模块经 main.py 做了 basicConfig(INFO)：本模块每份请求/每步补救都打 INFO，会刷满输出。
    # httpx 自己也每份请求打一行——discover 先导入全部模块再按序跑，轮到本模块时 test_main 已把它复原，要再压一次。
    # online_ocr 压到 ERROR 而不是 WARNING：有失败的一批有一行告警（F-2），本模块大半用例都在造失败——不压会
    # 刷满输出。要断言日志的用例自己用 assertLogs 捕获：它自带级别与处理器，不受这里压到的级别影响
    logging.getLogger("online_ocr").setLevel(logging.ERROR)
    logging.getLogger("httpx").setLevel(logging.WARNING)


def tearDownModule():
    for name in ("online_ocr", "httpx"):
        logging.getLogger(name).setLevel(logging.NOTSET)

API_KEY = "sk-test-key"
ENDPOINT = "https://ocr.example.invalid/v1/tools/ocr"
MIB = 1024 * 1024
# 零页 PDF：PyMuPDF 不允许保存零页文档（"cannot save with zero pages"），只能手写
ZERO_PAGE_PDF = (
    b"%PDF-1.4\n"
    b"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n"
    b"2 0 obj << /Type /Pages /Count 0 /Kids [] >> endobj\n"
    b"trailer << /Root 1 0 R /Size 3 >>\n%%EOF\n"
)


# ── 测试 PDF 构造与核对 ──────────────────────────────────────────────────────────

def marker_pdf(n: int) -> bytes:
    """n 页文字 PDF，第 i 页写 MARK-i（核对分片页序无重无漏）。"""
    doc = pymupdf.open()
    for i in range(n):
        doc.new_page().insert_text((72, 96), f"MARK-{i}")
    data = doc.tobytes()
    doc.close()
    return data


def noise_pdf(n: int, side: int = 360) -> bytes:
    """n 页「扫描件」PDF：每页嵌一幅随机噪声位图（≈ side²×3 字节，不可压缩）+ MARK-i。"""
    doc = pymupdf.open()
    for i in range(n):
        page = doc.new_page()
        pix = pymupdf.Pixmap(pymupdf.csRGB, side, side, os.urandom(side * side * 3), False)
        page.insert_image(page.rect, pixmap=pix)
        page.insert_text((72, 96), f"MARK-{i}")
    data = doc.tobytes()
    doc.close()
    return data


def page_markers(pdf_bytes: bytes) -> list:
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        return [page.get_text().strip() for page in doc]
    finally:
        doc.close()


def page_count(pdf_bytes: bytes) -> int:
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        return len(doc)
    finally:
        doc.close()


def markers_of(shards: list) -> list:
    out = []
    for shard in shards:
        out.extend(page_markers(shard))
    return out


# ── 假端点（httpx.MockTransport 处理器）──────────────────────────────────────────

def multipart_parts(request: httpx.Request) -> dict:
    """解析 multipart 请求体 → {字段名: (filename|None, content_type|None, 内容字节)}。"""
    boundary = request.headers["content-type"].split("boundary=", 1)[1].strip().encode()
    parts = {}
    for raw in request.content.split(b"--" + boundary):
        if not raw or raw.startswith(b"--"):
            continue  # 首段空、末段是结束符 --
        if raw.startswith(b"\r\n"):
            raw = raw[2:]
        if raw.endswith(b"\r\n"):
            raw = raw[:-2]
        head, _, content = raw.partition(b"\r\n\r\n")
        name = re.search(rb'name="([^"]+)"', head).group(1).decode()
        filename = re.search(rb'filename="([^"]+)"', head)
        ctype = re.search(rb"Content-Type:\s*([^\r\n]+)", head, re.IGNORECASE)
        parts[name] = (
            filename.group(1).decode() if filename else None,
            ctype.group(1).decode() if ctype else None,
            content,
        )
    return parts


def ok_response(n: int, name: str) -> httpx.Response:
    """DeepSeek 风格成功响应：n 页、index 0-based、每第 50 页标 length。"""
    pages = [
        {"index": i, "text": f"{name}#p{i}", "finish_reason": "length" if i % 50 == 49 else "stop"}
        for i in range(n)
    ]
    return httpx.Response(200, json={"page_count": n, "pages": pages, "usage": {"pages": n}})


async def ok_from_upload(request, name):
    """默认路由：按上传子 PDF 的真实页数回成功响应；图片上传（补救链的转正整页、上下两条）算 1 页。"""
    content = multipart_parts(request)["file"][2]
    return ok_response(1 if not content.startswith(b"%PDF") else page_count(content), name)


def reply(status: int, **kwargs):
    """预设响应路由：async (request, name) -> Response。"""
    async def route(request, name):
        return httpx.Response(status, **kwargs)
    return route


def reply_json(body: dict):
    async def route(request, name):
        return httpx.Response(200, json=body)
    return route


def raises(exc: BaseException):
    async def route(request, name):
        raise exc
    return route


class FakeEndpoint:
    """按分片文件名路由预设行为；记录到达的请求与 start/end 事件序列。"""

    def __init__(self, routes: dict | None = None):
        self.routes = routes or {}
        self.requests = []
        self.events = []

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        name = multipart_parts(request)["file"][0]
        self.requests.append(request)
        self.events.append(("start", name))
        response = await self.routes.get(name, ok_from_upload)(request, name)
        self.events.append(("end", name))
        return response

    def names(self) -> list:
        return [multipart_parts(r)["file"][0] for r in self.requests]


def make_client(endpoint: FakeEndpoint, **kwargs) -> OnlineOcrClient:
    return OnlineOcrClient(API_KEY, ENDPOINT, transport=httpx.MockTransport(endpoint), **kwargs)


async def wait_until(predicate, timeout: float = 2.0) -> None:
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() > deadline:
            raise AssertionError("等待条件超时")
        await asyncio.sleep(0.001)


def failed_ranges(result) -> list:
    return [(f["first"], f["last"], f["kind"]) for f in result.failed]


def spy_failures(client: OnlineOcrClient):
    """包住 state.record_failure 计次（仍调用真实现）：R-9 断言「每批至多记一次」。"""
    return patch.object(client.state, "record_failure", wraps=client.state.record_failure)


def page_response(text: str, finish_reason: str) -> httpx.Response:
    """单页上传的成功响应。"""
    return httpx.Response(200, json={"page_count": 1, "pages": [{"index": 0, "text": text, "finish_reason": finish_reason}]})


def reply_page(text: str, finish_reason: str):
    """预设路由：回单页响应。"""
    async def route(request, name):
        return page_response(text, finish_reason)
    return route


async def run_remediate(endpoint: FakeEndpoint, page_no: int = 7, text=None, page_pdf: bytes = None,
                        orient=None, notes: dict = None, **client_kwargs):
    """对一页文字 PDF（或指定 page_pdf）跑补救链；返回 (结果, client)。client 与调用同一事件循环。"""
    client = make_client(endpoint, **client_kwargs)
    try:
        return await remediate_length_page(client, marker_pdf(1) if page_pdf is None else page_pdf, page_no,
                                           text=text, orient=orient, notes=notes), client
    finally:
        await client.aclose()


# 补救链第 ③ 步（转正整页、上下两条、红通道两条）上传文件名的后缀
REGION_SUFFIXES = ("upright", "strip-top", "strip-bot", "red-top", "red-bot")


def regions_loop(page_no: int) -> dict:
    """让某一页的「转正整页、上下两条、红通道两条」全部复读——这一步没救回，接着往下走。"""
    stem = f"page-{page_no:04d}"
    return {f"{stem}-{suffix}.png": reply_page("", "length") for suffix in REGION_SUFFIXES}


def turned(degrees: int):
    """判朝向的替身：恒说这一页要顺时针转这么多度才正。"""
    async def decide(_image):
        return degrees
    return decide


def page_pixels(request: httpx.Request) -> tuple:
    """一次上传里的图：→ (宽, 高, 通道数)。非法的图在这里抛错。"""
    pix = pymupdf.Pixmap(multipart_parts(request)["file"][2])
    return pix.width, pix.height, pix.n


# 复读循环段：≥ 64 字的一段法条文本（测试断言其长度）
REPEAT_LOOP = (
    "第一章 总则 第一条 为规范招标投标活动，保护国家利益、社会公共利益和招标投标活动当事人的合法权益，"
    "提高经济效益，保证项目质量，制定本法。第二条 在中华人民共和国境内进行招标投标活动，适用本法。"
)


# ── 分片 ────────────────────────────────────────────────────────────────────────

class ShardSplitTest(unittest.TestCase):
    def test_page_cap_splits_300_pages_into_200_and_100(self):
        shards = split_shards(marker_pdf(300), max_mb=40, max_pages=200)
        self.assertEqual([page_count(s) for s in shards], [200, 100])
        for shard in shards:
            self.assertLessEqual(len(shard), 40 * MIB)
        self.assertEqual(markers_of(shards), [f"MARK-{i}" for i in range(300)])

    def test_byte_cap_shrinks_shards_below_limit(self):
        # 每页 ≈392KB 不可压缩：1MiB 上限下每份 2 页（3 页 ≈1.17MiB 装不下），页数上限 200 不触发
        shards = split_shards(noise_pdf(5), max_mb=1, max_pages=200)
        self.assertEqual([page_count(s) for s in shards], [2, 2, 1])
        for shard in shards:
            self.assertLessEqual(len(shard), 1 * MIB)
        self.assertEqual(markers_of(shards), [f"MARK-{i}" for i in range(5)])

    def test_oversized_single_page_becomes_its_own_shard(self):
        # 中间一页 ≈1.17MiB 单页就超 1MiB：无法再切，单独成份（允许超限），前后小页各自成份
        doc = pymupdf.open()
        doc.new_page().insert_text((72, 96), "MARK-0")
        big = doc.new_page()
        pix = pymupdf.Pixmap(pymupdf.csRGB, 640, 640, os.urandom(640 * 640 * 3), False)
        big.insert_image(big.rect, pixmap=pix)
        big.insert_text((72, 96), "MARK-1")
        doc.new_page().insert_text((72, 96), "MARK-2")
        pdf = doc.tobytes()
        doc.close()

        shards = split_shards(pdf, max_mb=1, max_pages=200)
        self.assertEqual([page_count(s) for s in shards], [1, 1, 1])
        self.assertGreater(len(shards[1]), MIB)
        self.assertLessEqual(len(shards[0]), MIB)
        self.assertEqual(markers_of(shards), ["MARK-0", "MARK-1", "MARK-2"])

    def test_small_input_is_one_shard(self):
        shards = split_shards(marker_pdf(5), max_mb=40, max_pages=200)
        self.assertEqual(len(shards), 1)
        self.assertEqual(page_count(shards[0]), 5)

    def test_empty_pdf_yields_no_shards(self):
        self.assertEqual(page_count(ZERO_PAGE_PDF), 0)
        self.assertEqual(split_shards(ZERO_PAGE_PDF, max_mb=40, max_pages=200), [])

    def test_zero_caps_do_not_loop_forever(self):
        # 上限 0 视为 1：按单页切分，不得死循环
        shards = split_shards(marker_pdf(3), max_mb=0, max_pages=0)
        self.assertEqual([page_count(s) for s in shards], [1, 1, 1])

    def test_invalid_pdf_raises_value_error(self):
        with self.assertRaises(ValueError):
            split_shards(b"not a pdf", max_mb=40, max_pages=200)


# ── 降级状态（本任务只做基础版；升档判定由 Task 2 填）─────────────────────────────

class DegradeStateTest(unittest.TestCase):
    def test_initial_is_full_with_configured_concurrencies(self):
        state = DegradeState()
        self.assertEqual(state.level, "full")
        self.assertEqual(state.inflight, 0)
        self.assertIsNone(state.last_failure_at)
        self.assertIsNone(state.last_recover_at)
        self.assertEqual(state.recover_ms, DEFAULT_RECOVER_MS)
        self.assertEqual(DEFAULT_RECOVER_MS, 300000)
        self.assertEqual((state.full_concurrency, state.degraded_concurrency), (12, 8))
        self.assertEqual((DEFAULT_FULL_CONCURRENCY, DEFAULT_DEGRADED_CONCURRENCY), (12, 8))
        self.assertEqual(state.effective_concurrency(), 12)

    def test_custom_concurrencies_and_recover_ms(self):
        state = DegradeState(full_concurrency=5, degraded_concurrency=3, recover_ms=1000)
        self.assertEqual((state.full_concurrency, state.degraded_concurrency, state.recover_ms), (5, 3, 1000))
        self.assertEqual(state.effective_concurrency(), 5)
        state.record_failure("rate_limit")
        self.assertEqual(state.effective_concurrency(), 3)

    def test_rate_limit_demotes_only_full_to_degraded_and_is_idempotent(self):
        state = DegradeState()
        for _ in range(5):  # 429 风暴：只降一档
            state.record_failure("rate_limit")
            self.assertEqual(state.level, "degraded")
        self.assertEqual(state.effective_concurrency(), 8)

    def test_rate_limit_never_reaches_local_even_from_degraded(self):
        state = DegradeState()
        state.record_failure("unavailable")  # → degraded
        for _ in range(5):
            state.record_failure("rate_limit")
        self.assertEqual(state.level, "degraded")
        state.record_failure("unavailable")  # 只有 unavailable 才把 degraded 降到 local
        self.assertEqual(state.level, "local")

    def test_unavailable_demotes_one_tier_per_call_then_stays_local(self):
        state = DegradeState()
        state.record_failure("unavailable")
        self.assertEqual((state.level, state.effective_concurrency()), ("degraded", 8))
        state.record_failure("unavailable")
        self.assertEqual((state.level, state.effective_concurrency()), ("local", 0))
        state.record_failure("unavailable")
        state.record_failure("rate_limit")
        self.assertEqual((state.level, state.effective_concurrency()), ("local", 0))

    def test_record_failure_stamps_last_failure_at(self):
        state = DegradeState()
        state.record_failure("rate_limit", now=100.0)
        self.assertEqual(state.last_failure_at, 100.0)
        state.record_failure("rate_limit", now=250.0)  # 不降档也刷新时间（最近一次失败）
        self.assertEqual(state.last_failure_at, 250.0)
        state.record_failure("unavailable", now=300.0)
        state.record_failure("unavailable", now=400.0)  # 已 local 仍刷新
        self.assertEqual(state.last_failure_at, 400.0)
        before = time.monotonic()
        state.record_failure("unavailable")
        self.assertGreaterEqual(state.last_failure_at, before)

    def test_real_clock_recovers_after_cooldown(self):
        # 状态机的时间基准是毫秒（与 recover_ms 同单位）：record_failure 的缺省时间戳与 try_recover 的入参
        # 必须出自同一个时钟。拿 time.monotonic()（秒）当入参，冷却会差一千倍（5 分钟变成 83 小时）——
        # 上面各条用例喂的都是合成的毫秒时刻，只有这条走真时钟（main.py 就是真时钟的调用方）。
        state = DegradeState(recover_ms=50)
        state.record_failure("unavailable")
        self.assertFalse(state.try_recover(state.now_ms()), "冷却未满：不升档")
        self.assertEqual(state.level, "degraded")
        time.sleep(0.08)
        self.assertTrue(state.try_recover(state.now_ms()))
        self.assertEqual(state.level, "full")

    def test_inflight_counter_increment_decrement_and_floor(self):
        state = DegradeState()
        state.begin_upload()
        state.begin_upload()
        self.assertEqual(state.inflight, 2)
        state.end_upload()
        self.assertEqual(state.inflight, 1)
        state.end_upload()
        state.end_upload()  # finally 里多调一次不得为负
        self.assertEqual(state.inflight, 0)

    def test_degraded_concurrency_above_full_is_clamped_with_warning(self):
        # R-13：降档不得放宽上限——degraded > full 时按 full 生效并告警一次（点名两值），不抛：
        # 「小机器把并发调低」只改 full 是合法配置
        with self.assertLogs("online_ocr", level="WARNING") as logs:
            state = DegradeState(full_concurrency=4, degraded_concurrency=6)
        self.assertEqual(len(logs.output), 1)
        self.assertIn("degraded_concurrency=6", logs.output[0])
        self.assertIn("full_concurrency=4", logs.output[0])
        self.assertEqual((state.full_concurrency, state.degraded_concurrency), (4, 4))
        state.record_failure("rate_limit")  # full → degraded：上限不动、更不会升
        self.assertEqual((state.level, state.effective_concurrency()), ("degraded", 4))

    def test_client_with_small_concurrency_clamps_default_degraded(self):
        async def scenario():
            with self.assertLogs("online_ocr", level="WARNING") as logs:
                client = make_client(FakeEndpoint(), concurrency=3, shard_max_pages=1)
            try:
                self.assertEqual(len(logs.output), 1)
                self.assertIn("degraded_concurrency=8", logs.output[0])
                self.assertIn("full_concurrency=3", logs.output[0])
                self.assertEqual((client.state.full_concurrency, client.state.degraded_concurrency), (3, 3))
            finally:
                await client.aclose()

        asyncio.run(scenario())

    def test_unusable_concurrencies_are_rejected(self):
        # 根本不可用的值才抛：full < 1 或 degraded < 1
        for kwargs in ({"full_concurrency": 0}, {"full_concurrency": -1},
                       {"degraded_concurrency": 0}, {"degraded_concurrency": -3}):
            with self.subTest(**kwargs), self.assertRaises(ValueError):
                DegradeState(**kwargs)
        with self.assertRaises(ValueError):
            OnlineOcrClient(API_KEY, ENDPOINT, concurrency=0)
        with self.assertNoLogs("online_ocr", level="WARNING"):
            DegradeState(full_concurrency=5, degraded_concurrency=5)  # 相等：不抛也不告警

    # ── 升档判定：冷却期满 且 在飞清零，一次只升一档 ─────────────────────────────

    def test_recover_waits_for_cooldown_window(self):
        state = DegradeState(recover_ms=1000)
        state.record_failure("rate_limit", now=10.0)  # → degraded
        before = (state.level, state.last_failure_at, state.last_recover_at, state.failed_recoveries)
        self.assertFalse(state.try_recover(10.0 + 999))  # 差 1ms 未满窗口
        self.assertEqual((state.level, state.last_failure_at, state.last_recover_at, state.failed_recoveries), before,
                         "返回 False 时状态一字不改")
        self.assertTrue(state.try_recover(10.0 + 1000))  # 恰满窗口即可升
        self.assertEqual((state.level, state.effective_concurrency()), ("full", 12))
        self.assertEqual(state.last_recover_at, 1010.0)

    def test_recover_waits_for_inflight_uploads_to_drain(self):
        # 「等当前任务结束」= 进程内全部在飞上传清零，不是等触发失败的那一份
        state = DegradeState(recover_ms=1000)
        state.record_failure("unavailable", now=10.0)
        for _ in range(3):
            state.begin_upload()
        self.assertFalse(state.try_recover(10.0 + 5000))  # 冷却早已期满，但同批其余 3 份仍在飞
        self.assertEqual(state.level, "degraded")
        for remaining in (2, 1):
            state.end_upload()
            self.assertEqual(state.inflight, remaining)
            self.assertFalse(state.try_recover(10.0 + 6000 + remaining))
            self.assertEqual(state.level, "degraded")
        self.assertIsNone(state.last_recover_at)
        state.end_upload()
        self.assertTrue(state.try_recover(10.0 + 7000))
        self.assertEqual(state.level, "full")

    def test_recover_climbs_one_tier_at_a_time(self):
        # 从「在线不可用」直接跳 12 路 = 拿 12 路去探一个刚挂掉的服务：分两步，各等一个完整窗口
        state = DegradeState(recover_ms=1000)
        state.record_failure("unavailable", now=0.0)
        state.record_failure("unavailable", now=0.0)  # local
        self.assertTrue(state.try_recover(1000.0))
        self.assertEqual((state.level, state.effective_concurrency()), ("degraded", 8))
        self.assertFalse(state.try_recover(1999.0))  # 距上次升档未满一个窗口
        self.assertEqual(state.level, "degraded")
        self.assertTrue(state.try_recover(2000.0))
        self.assertEqual((state.level, state.effective_concurrency()), ("full", 12))
        self.assertFalse(state.try_recover(99999.0))  # 已满档，无事可升
        self.assertEqual(state.last_recover_at, 2000.0)

    def test_failure_right_after_recovery_reverts_and_restarts_clock(self):
        state = DegradeState(recover_ms=1000)
        state.record_failure("rate_limit", now=0.0)  # degraded
        self.assertTrue(state.try_recover(1000.0))  # full @1000
        state.record_failure("rate_limit", now=1060.0)  # 升档后 1 分钟又 429 → 退回 degraded
        self.assertEqual((state.level, state.effective_concurrency()), ("degraded", 8))
        # 计时从这次失败重新起算：距升档已满窗口、距失败未满 → 不升
        self.assertFalse(state.try_recover(2000.0))
        self.assertTrue(state.try_recover(2060.0))
        self.assertEqual(state.level, "full")

    def test_unavailable_right_after_recovery_from_local_reverts_to_local(self):
        state = DegradeState(recover_ms=1000)
        state.record_failure("unavailable", now=0.0)
        state.record_failure("unavailable", now=0.0)  # local
        self.assertTrue(state.try_recover(1000.0))  # degraded
        state.record_failure("unavailable", now=1030.0)  # 窗口内又 unavailable → 退回 local
        self.assertEqual(state.level, "local")
        self.assertFalse(state.try_recover(2029.0))
        self.assertTrue(state.try_recover(2030.0))
        self.assertEqual(state.level, "degraded")

    def test_rate_limit_right_after_recovery_from_local_stays_degraded(self):
        # 「退回原档」撞上「429 永不落到 local」：端点答了 429 说明它活着、只是忙——停在 degraded
        state = DegradeState(recover_ms=1000)
        state.record_failure("unavailable", now=0.0)
        state.record_failure("unavailable", now=0.0)  # local
        self.assertTrue(state.try_recover(1000.0))  # degraded
        state.record_failure("rate_limit", now=1030.0)
        self.assertEqual((state.level, state.effective_concurrency()), ("degraded", 8))

    def test_repeated_failed_recoveries_back_off(self):
        # 连续 3 次「升档后窗口内又失败」→ 生效冷却 2×（10 分钟）；再 3 次 → 20 分钟封顶
        state = DegradeState()
        state.record_failure("unavailable", now=0.0)  # degraded @0
        t = 0.0
        expected = (300_000, 300_000, 600_000, 600_000, 600_000, 1_200_000)
        for i in range(6):
            t += state.effective_recover_ms()
            self.assertTrue(state.try_recover(t), f"第 {i + 1} 次升档应成功")
            self.assertEqual(state.level, "full")
            state.record_failure("rate_limit", now=t + 30_000)  # 升档 30s 后又失败 → 退回 degraded
            self.assertEqual(state.level, "degraded")
            self.assertEqual(state.effective_recover_ms(), expected[i], f"第 {i + 1} 次升档失败后")
            t += 30_000
        # 封顶：第 7 次失败也不再翻倍；基础值不变
        t += state.effective_recover_ms()
        self.assertTrue(state.try_recover(t))
        state.record_failure("rate_limit", now=t + 30_000)
        self.assertEqual(state.effective_recover_ms(), 1_200_000)
        self.assertEqual(state.recover_ms, 300_000)
        # 生效冷却 20 分钟：19:59.999 不升、20:00 升
        self.assertFalse(state.try_recover(t + 30_000 + 1_199_999))
        self.assertTrue(state.try_recover(t + 30_000 + 1_200_000))

    def test_counter_resets_when_a_recovery_survives_a_full_window(self):
        # 升档后安稳度过整个窗口 = 端点已稳：连续失败计数与生效冷却回到初始（在下一记失败时结算）
        state = DegradeState(recover_ms=1000)
        state.record_failure("unavailable", now=0.0)
        for i in range(3):
            self.assertTrue(state.try_recover(i * 1030.0 + 1000.0))
            state.record_failure("rate_limit", now=i * 1030.0 + 1030.0)  # 每次升档 30s 后又失败
        self.assertEqual((state.failed_recoveries, state.effective_recover_ms()), (3, 2000))
        self.assertTrue(state.try_recover(3 * 1030.0 + 2000.0))  # 窗口已翻倍，按 2000 等
        self.assertFalse(state.try_recover(3 * 1030.0 + 2000.0 + 1999.0))  # 已 full：无事可升
        state.record_failure("unavailable", now=3 * 1030.0 + 2000.0 + 5000.0)  # 5s 无事后的一次新失败
        self.assertEqual((state.failed_recoveries, state.effective_recover_ms()), (0, 1000))
        self.assertEqual(state.level, "degraded")
        self.assertFalse(state.try_recover(3 * 1030.0 + 2000.0 + 5000.0 + 999.0))
        self.assertTrue(state.try_recover(3 * 1030.0 + 2000.0 + 5000.0 + 1000.0))

    def test_counter_resets_at_promotion_after_previous_recovery_survived(self):
        # local→degraded 的升档安稳度过窗口后，下一次升 degraded→full 时计数已清零：
        # 紧接着的失败是新账的第 1 次，不是旧账的第 4 次
        state = DegradeState(recover_ms=1000)
        state.record_failure("unavailable", now=0.0)
        for i in range(3):
            self.assertTrue(state.try_recover(i * 1030.0 + 1000.0))
            state.record_failure("rate_limit", now=i * 1030.0 + 1030.0)
        self.assertEqual(state.effective_recover_ms(), 2000)
        state.record_failure("unavailable", now=3 * 1030.0 + 1031.0)  # degraded → local
        self.assertTrue(state.try_recover(3 * 1030.0 + 1031.0 + 2000.0))  # local → degraded，计数未动（期间有过失败）
        self.assertEqual(state.failed_recoveries, 3)
        self.assertTrue(state.try_recover(3 * 1030.0 + 1031.0 + 4000.0))  # degraded → full：上一升档已安稳度过窗口
        self.assertEqual(state.failed_recoveries, 0)
        state.record_failure("rate_limit", now=3 * 1030.0 + 1031.0 + 4000.0 + 30.0)
        self.assertEqual((state.failed_recoveries, state.effective_recover_ms()), (1, 1000))

    def test_second_failure_without_intervening_recovery_is_not_another_failed_recovery(self):
        # 升档后批 A 失败、还没来得及再升档批 B 又失败：B 不是「升档失败」，计数不涨
        state = DegradeState(recover_ms=1000)
        state.record_failure("unavailable", now=0.0)
        self.assertTrue(state.try_recover(1000.0))
        state.record_failure("unavailable", now=1030.0)  # 批 A：full → degraded
        state.record_failure("unavailable", now=1040.0)  # 批 B：degraded → local
        self.assertEqual((state.level, state.failed_recoveries), ("local", 1))

    def test_full_tier_never_recovers_and_never_mutates(self):
        state = DegradeState(recover_ms=1000)
        self.assertFalse(state.try_recover(0.0))
        self.assertFalse(state.try_recover(1e9))
        self.assertEqual((state.level, state.last_recover_at, state.failed_recoveries), ("full", None, 0))


# ── 在线客户端 ──────────────────────────────────────────────────────────────────

class OnlineClientTest(unittest.TestCase):
    def test_client_is_direct_no_proxy(self):
        # dev 进程继承 shell 代理变量：客户端必须 trust_env=False 直连，不挂任何代理 transport
        proxies = {"HTTPS_PROXY": "http://127.0.0.1:7897", "ALL_PROXY": "socks5://127.0.0.1:7897"}
        with patch.dict(os.environ, proxies):
            client = OnlineOcrClient(API_KEY, ENDPOINT)
        self.assertIsInstance(client._transport, httpx.AsyncHTTPTransport)
        self.assertIs(client._http._transport, client._transport)
        self.assertFalse(client._http.trust_env)
        self.assertEqual(client._http._mounts, {}, "不得按环境变量挂代理")
        self.assertEqual((client.state.full_concurrency, client.state.degraded_concurrency), (12, 8))

    def test_state_is_configured_from_constructor(self):
        client = make_client(FakeEndpoint(), concurrency=5, degraded_concurrency=3, recover_ms=1234,
                             shard_max_mb=2, shard_max_pages=7)
        self.assertIsInstance(client.state, DegradeState)
        self.assertEqual(client.state.effective_concurrency(), 5)
        self.assertEqual(client.state.degraded_concurrency, 3)
        self.assertEqual(client.state.recover_ms, 1234)
        self.assertEqual((client.shard_max_mb, client.shard_max_pages), (2, 7))

    def test_recognize_parses_pages_and_finish_reason(self):
        async def scenario():
            endpoint = FakeEndpoint()
            client = make_client(endpoint)
            try:
                result = await client.recognize_pdf(marker_pdf(300))
            finally:
                await client.aclose()
            self.assertEqual(endpoint.names(), ["shard-0000-0199.pdf", "shard-0200-0299.pdf"])
            return result

        result = asyncio.run(scenario())
        self.assertEqual(result.failed, [])
        self.assertEqual([p["page"] for p in result.pages], list(range(300)))
        self.assertEqual({tuple(sorted(p)) for p in result.pages}, {("finish_reason", "page", "text")})
        self.assertEqual({p["page"] for p in result.pages if p["finish_reason"] == "length"},
                         {49, 99, 149, 199, 249, 299})
        # index 是份内 0-based：第二份的 index 49 回位成文档第 249 页
        self.assertEqual(result.pages[249]["text"], "shard-0200-0299.pdf#p49")
        self.assertEqual(result.pages[0]["text"], "shard-0000-0199.pdf#p0")

    def test_page_offset_shifts_page_numbers_and_filenames(self):
        async def scenario():
            endpoint = FakeEndpoint()
            client = make_client(endpoint)
            try:
                result = await client.recognize_pdf(marker_pdf(3), page_offset=100)
            finally:
                await client.aclose()
            return endpoint, result

        endpoint, result = asyncio.run(scenario())
        self.assertEqual(endpoint.names(), ["shard-0100-0102.pdf"])
        self.assertEqual([p["page"] for p in result.pages], [100, 101, 102])
        self.assertEqual(result.failed, [])

    def test_upload_carries_purpose_and_auth(self):
        async def scenario():
            endpoint = FakeEndpoint()
            client = make_client(endpoint)
            try:
                await client.recognize_pdf(marker_pdf(3))
            finally:
                await client.aclose()
            return endpoint.requests[0]

        request = asyncio.run(scenario())
        self.assertEqual(request.method, "POST")
        self.assertEqual(str(request.url), ENDPOINT)
        self.assertEqual(request.headers["authorization"], f"Bearer {API_KEY}")
        self.assertTrue(request.headers["content-type"].startswith("multipart/form-data; boundary="))
        parts = multipart_parts(request)
        self.assertEqual(set(parts), {"purpose", "file"}, "端点只收两个字段，多一个字段即 400")
        self.assertEqual(parts["purpose"], (None, None, b"text_recognition"))
        filename, ctype, content = parts["file"]
        self.assertEqual(filename, "shard-0000-0002.pdf")
        self.assertEqual(ctype, "application/pdf")
        self.assertEqual(page_markers(content), ["MARK-0", "MARK-1", "MARK-2"])

    def test_shard_limit_follows_client_settings(self):
        async def scenario():
            endpoint = FakeEndpoint()
            client = make_client(endpoint, shard_max_mb=40, shard_max_pages=3)
            try:
                await client.recognize_pdf(marker_pdf(7))
            finally:
                await client.aclose()
            return endpoint.names()

        self.assertEqual(asyncio.run(scenario()),
                         ["shard-0000-0002.pdf", "shard-0003-0005.pdf", "shard-0006-0006.pdf"])

    def test_concurrency_is_capped_and_inflight_tracked(self):
        async def scenario():
            go = asyncio.Event()

            async def hold(request, name):
                await go.wait()
                return await ok_from_upload(request, name)

            endpoint = FakeEndpoint({f"shard-000{i}-000{i}.pdf": hold for i in range(5)})
            # 小机器只调低 full 是合法配置（R-13）：缺省 degraded 8 被夹到 2 并告警一次，不抛
            with self.assertLogs("online_ocr", level="WARNING"):
                client = make_client(endpoint, concurrency=2, shard_max_pages=1)
            try:
                task = asyncio.create_task(client.recognize_pdf(marker_pdf(5)))
                await wait_until(lambda: len(endpoint.requests) == 2)
                await asyncio.sleep(0.01)  # 再让出几轮：第 3 份必须还在排队
                self.assertEqual(len(endpoint.requests), 2)
                self.assertEqual(client.state.inflight, 2)
                go.set()
                result = await task
                self.assertEqual(len(endpoint.requests), 5)
                self.assertEqual(client.state.inflight, 0)
                self.assertEqual([p["page"] for p in result.pages], [0, 1, 2, 3, 4])
                self.assertEqual(result.failed, [])
            finally:
                await client.aclose()

        asyncio.run(scenario())

    def test_429_marks_rate_limit_and_demotes_to_degraded(self):
        async def scenario():
            endpoint = FakeEndpoint({"shard-0000-0000.pdf": reply(429, headers={"Retry-After": "3"})})
            client = make_client(endpoint, shard_max_pages=1)
            try:
                result = await client.recognize_pdf(marker_pdf(1))
            finally:
                await client.aclose()
            return client, result

        client, result = asyncio.run(scenario())
        self.assertEqual(result.pages, [])
        self.assertEqual(failed_ranges(result), [(0, 0, "rate_limit")])
        self.assertIn("429", result.failed[0]["detail"])
        self.assertIn("Retry-After=3", result.failed[0]["detail"])
        self.assertEqual((client.state.level, client.state.effective_concurrency()), ("degraded", 8))
        self.assertIsNotNone(client.state.last_failure_at)
        self.assertEqual(client.state.inflight, 0)

    def test_server_error_and_auth_failure_are_unavailable(self):
        for status in (500, 502, 503, 401, 403):
            with self.subTest(status=status):
                async def scenario():
                    endpoint = FakeEndpoint({"shard-0000-0000.pdf": reply(status, text="err")})
                    client = make_client(endpoint, shard_max_pages=1)
                    try:
                        result = await client.recognize_pdf(marker_pdf(1))
                    finally:
                        await client.aclose()
                    return client, result

                client, result = asyncio.run(scenario())
                self.assertEqual(result.pages, [])
                self.assertEqual(failed_ranges(result), [(0, 0, "unavailable")])
                self.assertIn(str(status), result.failed[0]["detail"])
                self.assertEqual(client.state.level, "degraded")

    def test_transport_error_is_unavailable(self):
        async def scenario():
            endpoint = FakeEndpoint({"shard-0000-0000.pdf": raises(httpx.ConnectError("[Errno 111] Connection refused"))})
            client = make_client(endpoint, shard_max_pages=1)
            try:
                result = await client.recognize_pdf(marker_pdf(1))
            finally:
                await client.aclose()
            return client, result

        client, result = asyncio.run(scenario())
        self.assertEqual(failed_ranges(result), [(0, 0, "unavailable")])
        self.assertIn("ConnectError", result.failed[0]["detail"])
        self.assertEqual(client.state.level, "degraded")

    def test_timeout_is_unavailable(self):
        async def scenario():
            async def hang(request, name):
                await asyncio.sleep(5)

            endpoint = FakeEndpoint({"shard-0000-0000.pdf": hang})
            client = make_client(endpoint, shard_max_pages=1, timeout_s=0.05)
            started = time.monotonic()
            try:
                result = await client.recognize_pdf(marker_pdf(1))
            finally:
                await client.aclose()
            return client, result, time.monotonic() - started

        client, result, elapsed = asyncio.run(scenario())
        self.assertLess(elapsed, 1.0)
        self.assertEqual(failed_ranges(result), [(0, 0, "unavailable")])
        self.assertIn("超时", result.failed[0]["detail"])
        self.assertEqual(client.state.level, "degraded")
        self.assertEqual(client.state.inflight, 0)

    def test_other_4xx_fails_shard_without_degrading(self):
        # 413：请求本身有误（份太大），是调用方的 bug——不作为「端点不可用」的证据
        async def scenario():
            endpoint = FakeEndpoint({"shard-0000-0000.pdf": reply(413, text="<html>413</html>")})
            client = make_client(endpoint, shard_max_pages=1)
            try:
                result = await client.recognize_pdf(marker_pdf(1))
            finally:
                await client.aclose()
            return client, result

        client, result = asyncio.run(scenario())
        self.assertEqual(failed_ranges(result), [(0, 0, "unavailable")])
        self.assertIn("413", result.failed[0]["detail"])
        self.assertEqual(client.state.level, "full")
        self.assertIsNone(client.state.last_failure_at)

    def test_malformed_success_body_fails_shard_without_degrading(self):
        async def scenario():
            endpoint = FakeEndpoint({"shard-0000-0000.pdf": reply(200, text="<html>oops</html>")})
            client = make_client(endpoint, shard_max_pages=1)
            try:
                result = await client.recognize_pdf(marker_pdf(1))
            finally:
                await client.aclose()
            return client, result

        client, result = asyncio.run(scenario())
        self.assertEqual(result.pages, [])
        self.assertEqual(failed_ranges(result), [(0, 0, "unavailable")])
        self.assertEqual(client.state.level, "full")

    def test_single_shard_failure_keeps_other_shards_results(self):
        async def scenario():
            endpoint = FakeEndpoint({"shard-0001-0001.pdf": reply(500, text="boom")})
            client = make_client(endpoint, shard_max_pages=1)
            try:
                return await client.recognize_pdf(marker_pdf(3))
            finally:
                await client.aclose()

        result = asyncio.run(scenario())
        self.assertEqual([p["page"] for p in result.pages], [0, 2])
        self.assertEqual(failed_ranges(result), [(1, 1, "unavailable")])

    def test_shards_complete_out_of_order_but_pages_sorted(self):
        async def scenario():
            async def slow(request, name):
                await asyncio.sleep(0.02)
                return await ok_from_upload(request, name)

            endpoint = FakeEndpoint({"shard-0000-0000.pdf": slow})  # 第 0 份最晚回
            client = make_client(endpoint, shard_max_pages=1)
            try:
                return await client.recognize_pdf(marker_pdf(4))
            finally:
                await client.aclose()

        result = asyncio.run(scenario())
        self.assertEqual([p["page"] for p in result.pages], [0, 1, 2, 3])

    def test_local_tier_sends_nothing_and_reports_whole_range(self):
        async def scenario():
            endpoint = FakeEndpoint()
            client = make_client(endpoint, shard_max_pages=1)
            client.state.record_failure("unavailable")
            client.state.record_failure("unavailable")
            try:
                result = await client.recognize_pdf(marker_pdf(3), page_offset=10)
            finally:
                await client.aclose()
            return endpoint, result

        endpoint, result = asyncio.run(scenario())
        self.assertEqual(endpoint.requests, [])
        self.assertEqual(result.pages, [])
        self.assertEqual(failed_ranges(result), [(10, 12, "unavailable")])
        self.assertIn("local", result.failed[0]["detail"])

    # ── R-9：降级按批记、批结束记、至多一次 ───────────────────────────────────────

    def _recognize_with_spy(self, routes: dict, pages: int, **client_kwargs):
        """建客户端 + record_failure 间谍，识别 pages 页；返回 (client, result, spy)。"""
        async def scenario():
            endpoint = FakeEndpoint(routes)
            client = make_client(endpoint, **client_kwargs)
            with spy_failures(client) as record:
                try:
                    result = await client.recognize_pdf(marker_pdf(pages))
                finally:
                    await client.aclose()
            return client, result, record

        return asyncio.run(scenario())

    def test_three_simultaneous_timeouts_in_one_batch_leave_level_degraded(self):
        # 一次网络抖动让同批 3 份同时超时，只是「一批失败」：只降一档，不得批内直落 local
        async def hang(request, name):
            await asyncio.sleep(5)

        client, result, record = self._recognize_with_spy(
            {f"shard-000{i}-000{i}.pdf": hang for i in range(3)}, 3, shard_max_pages=1, timeout_s=0.05)
        self.assertEqual(failed_ranges(result), [(i, i, "unavailable") for i in range(3)])
        self.assertEqual((client.state.level, client.state.effective_concurrency()), ("degraded", 8))
        record.assert_called_once_with("unavailable")
        self.assertEqual(client.state.inflight, 0)

    def test_batch_mixing_unavailable_and_rate_limit_records_unavailable_once(self):
        client, result, record = self._recognize_with_spy(
            {"shard-0000-0000.pdf": reply(429, text="busy"),
             "shard-0001-0001.pdf": reply(503, text="down")}, 3, shard_max_pages=1)
        self.assertEqual(failed_ranges(result), [(0, 0, "rate_limit"), (1, 1, "unavailable")])
        self.assertEqual([p["page"] for p in result.pages], [2])
        record.assert_called_once_with("unavailable")  # unavailable 降得深：二者都有时记它
        self.assertEqual(client.state.level, "degraded")

    def test_429_storm_in_one_batch_records_rate_limit_once(self):
        client, result, record = self._recognize_with_spy(
            {f"shard-{i:04d}-{i:04d}.pdf": reply(429, text="busy") for i in range(5)}, 5, shard_max_pages=1)
        self.assertEqual(failed_ranges(result), [(i, i, "rate_limit") for i in range(5)])
        record.assert_called_once_with("rate_limit")
        self.assertEqual((client.state.level, client.state.effective_concurrency()), ("degraded", 8))

    def test_batch_of_non_degradable_failures_records_nothing(self):
        # 413（调用方的 bug）与畸形 2xx 同批：都不是端点不健康的证据，一次也不记
        client, result, record = self._recognize_with_spy(
            {"shard-0000-0000.pdf": reply(413, text="big"),
             "shard-0001-0001.pdf": reply(200, text="<html>oops</html>")}, 2, shard_max_pages=1)
        self.assertEqual(failed_ranges(result), [(0, 0, "unavailable"), (1, 1, "unavailable")])
        record.assert_not_called()
        self.assertEqual((client.state.level, client.state.last_failure_at), ("full", None))

        # 2xx 缺页：端点有响应，同样不计入
        pages = [{"index": 0, "text": "a", "finish_reason": "stop"}]
        client, result, record = self._recognize_with_spy(
            {"shard-0000-0001.pdf": reply_json({"page_count": 2, "pages": pages})}, 2)
        self.assertEqual(failed_ranges(result), [(1, 1, "unavailable")])
        record.assert_not_called()
        self.assertEqual(client.state.level, "full")

    def test_local_tier_rejections_do_not_record_failure(self):
        # 入口已是 local：整段按一个区间报失败、一份都不发；档位已 local，没有可记的降级
        async def scenario():
            endpoint = FakeEndpoint()
            client = make_client(endpoint, shard_max_pages=1)
            client.state.record_failure("unavailable")
            client.state.record_failure("unavailable")
            with spy_failures(client) as record:
                try:
                    result = await client.recognize_pdf(marker_pdf(2))
                finally:
                    await client.aclose()
            return endpoint, client, result, record

        endpoint, client, result, record = asyncio.run(scenario())
        self.assertEqual(endpoint.requests, [])
        self.assertEqual(failed_ranges(result), [(0, 1, "unavailable")])
        record.assert_not_called()
        self.assertEqual(client.state.level, "local")

    def test_two_consecutive_batches_with_unavailable_reach_local(self):
        # R-9 净语义：落到 local 的是「连续两批 unavailable」，不是一批里的两份。一批至多记一次，调用方又保证
        # 一次请求至多记一次（R-46）——所以这里的两批，在 /ocr 请求的层面就是连续两个请求
        async def scenario():
            endpoint = FakeEndpoint({"shard-0000-0000.pdf": reply(500, text="boom")})
            client = make_client(endpoint, shard_max_pages=1)
            try:
                await client.recognize_pdf(marker_pdf(1))
                after_first = client.state.level
                await client.recognize_pdf(marker_pdf(1))
            finally:
                await client.aclose()
            return client, after_first

        client, after_first = asyncio.run(scenario())
        self.assertEqual(after_first, "degraded")
        self.assertEqual(client.state.level, "local")

    # ── R-46：一次请求内 unavailable 证据至多记一次（补发一轮不重复计）────────────

    def _recognize_resend(self, routes: dict, pages: int) -> tuple:
        """以补发一轮的调用形态（record_unavailable=False）识别 pages 页；返回 (client, result, spy)。"""
        async def scenario():
            endpoint = FakeEndpoint(routes)
            client = make_client(endpoint, shard_max_pages=1)
            with spy_failures(client) as record:
                try:
                    result = await client.recognize_pdf(marker_pdf(pages), record_unavailable=False)
                finally:
                    await client.aclose()
            return client, result, record

        return asyncio.run(scenario())

    def test_resend_round_records_no_unavailable_evidence(self):
        # 第一轮已记过 unavailable，调用方给补发一轮传 record_unavailable=False：本批的 unavailable 证据不记
        client, result, record = self._recognize_resend(
            {f"shard-{i:04d}-{i:04d}.pdf": reply(500, text="boom") for i in range(3)}, 3)
        self.assertEqual(failed_ranges(result), [(i, i, "unavailable") for i in range(3)])
        self.assertIsNone(result.degrade, "本批什么都没记")
        record.assert_not_called()
        self.assertEqual((client.state.level, client.state.last_failure_at), ("full", None))

    def test_resend_round_still_records_rate_limit(self):
        # rate_limit 重复记无害：补发一轮里仍有 429 照记（同批的 unavailable 不记）
        client, result, record = self._recognize_resend(
            {"shard-0000-0000.pdf": reply(429, text="busy"),
             "shard-0001-0001.pdf": reply(503, text="down")}, 2)
        self.assertEqual(result.degrade, "rate_limit")
        record.assert_called_once_with("rate_limit")
        self.assertEqual(client.state.level, "degraded")

    def test_batch_result_reports_what_it_recorded(self):
        # RecognizeResult.degrade = 本批记进状态机的失败种类；调用方据此决定补发一轮还记不记 unavailable
        client, result, record = self._recognize_with_spy(
            {"shard-0000-0000.pdf": reply(500, text="boom")}, 1, shard_max_pages=1)
        self.assertEqual(result.degrade, "unavailable")
        record.assert_called_once_with("unavailable")
        client, result, record = self._recognize_with_spy(
            {"shard-0000-0000.pdf": reply(429, text="busy")}, 1, shard_max_pages=1)
        self.assertEqual(result.degrade, "rate_limit")
        client, result, record = self._recognize_with_spy({}, 1, shard_max_pages=1)
        self.assertIsNone(result.degrade, "没有失败：没记")
        client, result, record = self._recognize_with_spy(
            {"shard-0000-0000.pdf": reply(413, text="big")}, 1, shard_max_pages=1)
        self.assertIsNone(result.degrade, "不计降级的失败：没记")

    # ── F-2：失败原因可见化（机器可读的 reason、每批一行告警）；日志不含响应体 ──────────

    def test_failed_entries_carry_a_reason_from_a_closed_set(self):
        # 每个失败条目带封闭集合 FailureReason 里的 reason（排障按它计数）；HTTP 失败另带 status，
        # 传输错另带 error（异常类名）。每一种构造失败条目的地方都要归入集合——所以最后核对「全部出现过」
        seen = set()
        http_expectations = {
            429: ("rate_limit", "http_429"), 401: ("unavailable", "http_auth"), 403: ("unavailable", "http_auth"),
            500: ("unavailable", "http_5xx"), 502: ("unavailable", "http_5xx"), 503: ("unavailable", "http_5xx"),
            400: ("unavailable", "http_4xx"), 404: ("unavailable", "http_4xx"), 413: ("unavailable", "http_4xx"),
        }
        for status, (kind, reason) in http_expectations.items():
            with self.subTest(status=status):
                _, result, _ = self._recognize_with_spy(
                    {"shard-0000-0000.pdf": reply(status, text="err")}, 1, shard_max_pages=1)
                self.assertEqual([(e["kind"], e["reason"], e["status"]) for e in result.failed],
                                 [(kind, reason, status)])
                self.assertNotIn("error", result.failed[0], "HTTP 失败没有异常类名")
                seen.add(reason)

        transport_errors = {
            "ConnectError": httpx.ConnectError("[Errno 111] Connection refused"),
            "ConnectTimeout": httpx.ConnectTimeout("timed out"),
            "ReadTimeout": httpx.ReadTimeout("read timed out"),
        }
        for class_name, exc in transport_errors.items():
            with self.subTest(transport=class_name):
                _, result, _ = self._recognize_with_spy(
                    {"shard-0000-0000.pdf": raises(exc)}, 1, shard_max_pages=1)
                self.assertEqual([(e["kind"], e["reason"], e["error"]) for e in result.failed],
                                 [("unavailable", "transport_error", class_name)])
                self.assertNotIn("status", result.failed[0], "传输错没有 HTTP 状态码")
        seen.add("transport_error")

        async def hang(request, name):
            await asyncio.sleep(5)

        _, result, _ = self._recognize_with_spy({"shard-0000-0000.pdf": hang}, 1, shard_max_pages=1, timeout_s=0.05)
        self.assertEqual([(e["kind"], e["reason"], e["timed_out"]) for e in result.failed],
                         [("unavailable", "timeout", True)])
        seen.add("timeout")

        payload_cases = [
            ({"shard-0000-0000.pdf": reply(200, text="<html>oops</html>")}, 1, "bad_json"),
            ({"shard-0000-0000.pdf": reply_json([])}, 1, "bad_payload"),
            ({"shard-0000-0000.pdf": reply_json({"page_count": 1})}, 1, "bad_payload"),  # 没有 pages 键
            ({"shard-0000-0000.pdf": reply_json({"pages": "nope"})}, 1, "bad_payload"),
            ({"shard-0000-0000.pdf": reply_json({"pages": [1]})}, 1, "bad_payload"),  # 页条目不是对象
            ({"shard-0000-0001.pdf": reply_json({"page_count": 2, "pages": [
                {"index": 0, "text": "a", "finish_reason": "stop"}]})}, 2, "missing_pages"),
        ]
        for routes, pages, reason in payload_cases:
            with self.subTest(reason=reason, pages=pages):
                _, result, _ = self._recognize_with_spy(routes, pages)
                self.assertEqual({e["reason"] for e in result.failed}, {reason})
                seen.add(reason)

        # 档位闸拒发：入口已是 local，整段记一条
        def to_local(client: OnlineOcrClient) -> None:
            client.state.record_failure("unavailable")
            client.state.record_failure("unavailable")

        output, result = self._failing_batch_warning({}, 2, prepare=to_local, shard_max_pages=1)
        self.assertEqual([(e["kind"], e["reason"]) for e in result.failed], [("unavailable", "gate_local")])
        seen.add("gate_local")
        # 入口已是 local：页确实转由本机识别了，同样一行告警（没有「批」，故没有每批 INFO 行）
        self.assertEqual(len(output), 1, output)
        for fragment in ("[online-ocr]", "failed=1", "gate_local=1", "degrade=none", "level=local"):
            self.assertIn(fragment, output[0])

        self.assertEqual(seen, set(get_args(online_ocr.FailureReason)),
                         "封闭集合里的每一种都在上面出现过；新增构造失败条目的地方必须归入其一")

    def _failing_batch_warning(self, routes: dict, pages: int, prepare=None, **client_kwargs) -> tuple:
        """识别一批并收集 online_ocr 的 WARNING 行。prepare(client) 可在识别前布置档位。
        返回 (WARNING 行, 结果)；每批 INFO 行不在其内。"""
        async def scenario():
            endpoint = FakeEndpoint(routes)
            client = make_client(endpoint, **client_kwargs)
            if prepare is not None:
                prepare(client)
            try:
                with self.assertLogs("online_ocr", level="WARNING") as logs:
                    result = await client.recognize_pdf(marker_pdf(pages))
            finally:
                await client.aclose()
            return logs.output, result

        return asyncio.run(scenario())

    def test_failed_batch_logs_one_warning_with_counts_per_reason(self):
        # 一批里一份 413、一份 503：恰好一行 WARN，按 reason 计数两种各 1，行尾是当前档位
        output, _ = self._failing_batch_warning(
            {"shard-0000-0000.pdf": reply(413, text="big"),
             "shard-0001-0001.pdf": reply(503, text="down")}, 3, shard_max_pages=1)
        self.assertEqual(len(output), 1, output)
        self.assertIn("[online-ocr]", output[0])
        for fragment in ("failed=2", "http_4xx=1", "http_5xx=1", "level=degraded"):  # 503 计入降级：full → degraded
            self.assertIn(fragment, output[0])

    def test_warning_line_adds_statuses_exception_classes_and_missing_page_counts(self):
        # 计数之外只带排障要用的三类细节：HTTP 状态码、传输错的异常类名、缺页数
        short = reply_json({"page_count": 2, "pages": [{"index": 0, "text": "a", "finish_reason": "stop"}]})
        output, _ = self._failing_batch_warning({
            "shard-0000-0001.pdf": raises(httpx.ConnectError("[Errno 111] Connection refused")),
            "shard-0002-0003.pdf": raises(httpx.ReadTimeout("read timed out")),
            "shard-0004-0005.pdf": reply(503, text="down"),
            "shard-0006-0007.pdf": short,  # 发 2 页只回 1 页
        }, 8, shard_max_pages=2)
        self.assertEqual(len(output), 1, output)
        for fragment in ("failed=4", "transport_error=2[ConnectError,ReadTimeout]", "http_5xx=1[503]",
                         "missing_pages=1[1页]", "level=degraded"):
            self.assertIn(fragment, output[0])

    def test_warning_line_counts_each_failed_page_range_once_even_when_not_degrading(self):
        # 不计降级的失败（缺页 2xx）此前把页交给本机时一行日志都没有；现在同样一行 WARN，档位不动
        short = reply_json({"page_count": 3, "pages": [
            {"index": 0, "text": "a", "finish_reason": "stop"},
            {"index": 2, "text": "c", "finish_reason": "stop"}]})  # 缺中间一页
        output, _ = self._failing_batch_warning({"shard-0000-0002.pdf": short}, 3)
        self.assertEqual(len(output), 1, output)
        for fragment in ("failed=1", "missing_pages=1[1页]", "degrade=none", "level=full"):
            self.assertIn(fragment, output[0])

    def test_clean_batch_logs_no_warning(self):
        # 没有失败的一批只有每批 INFO 行：告警只在有失败时出现
        async def scenario():
            client = make_client(FakeEndpoint(), shard_max_pages=1)
            try:
                with self.assertNoLogs("online_ocr", level="WARNING"):
                    result = await client.recognize_pdf(marker_pdf(3))
            finally:
                await client.aclose()
            return result

        self.assertEqual(asyncio.run(scenario()).failed, [])

    def test_logs_and_failure_details_never_carry_response_bodies(self):
        # 哨兵：鉴权失败的服务商错误体、非 JSON 的 2xx 体、畸形 2xx 体里各放一个独一无二的串——这次识别期间
        # 本模块与 httpx 的全部日志记录里不得出现任何一个；失败条目的 detail 只有状态码
        sentinels = ("SENTINEL-AUTH-BODY", "SENTINEL-HTML-BODY", "SENTINEL-PAYLOAD-BODY")

        async def scenario():
            endpoint = FakeEndpoint({
                "shard-0000-0000.pdf": reply(401, json={"error": {"message": f"bad key {sentinels[0]}"}}),
                "shard-0001-0001.pdf": reply(200, text=f"<html>{sentinels[1]}</html>"),
                "shard-0002-0002.pdf": reply_json({"pages": "nope", "echo": sentinels[2]}),
            })
            client = make_client(endpoint, shard_max_pages=1)
            try:
                with self.assertLogs("online_ocr", level="INFO") as own, \
                        self.assertLogs("httpx", level="INFO") as transport_logs:
                    result = await client.recognize_pdf(marker_pdf(3))
            finally:
                await client.aclose()
            return own.output, transport_logs.output, result

        own, transport_logs, result = asyncio.run(scenario())
        self.assertEqual([e["reason"] for e in result.failed], ["http_auth", "bad_json", "bad_payload"])
        # 两类行都真的打过：每批一行 INFO、有失败的一批一行告警；httpx 每个请求一行
        self.assertTrue(any("[online-ocr] batch shards=" in line for line in own), own)
        self.assertTrue(any("[online-ocr] batch failures" in line for line in own), own)
        self.assertEqual(len(transport_logs), 3, transport_logs)
        for sentinel in sentinels:
            self.assertNotIn(sentinel, "\n".join(own + transport_logs))
        # 失败详情只有状态码：鉴权失败时服务商的错误体可能带回显的密钥片段
        self.assertEqual(result.failed[0]["detail"], "HTTP 401")

    def test_demotion_to_local_mid_batch_keeps_inflight_and_skips_queued(self):
        # R-9：批内自己的失败要到批结束才记降级，批中降档只可能来自别处（别批上报）——
        # 这里让第 0 份在飞时「另一批结束并上报 unavailable」，考的是闸门：排队的份按新档位走、在飞的不打断
        async def scenario():
            go = asyncio.Event()
            holder = {}

            async def hold(request, name):
                await go.wait()
                return await ok_from_upload(request, name)

            async def other_batch_reports_then_500(request, name):
                holder["report"]("unavailable")  # 别批上报：degraded → local（走真方法，不经间谍）
                return httpx.Response(500, text="boom")

            endpoint = FakeEndpoint({"shard-0000-0000.pdf": other_batch_reports_then_500,
                                     "shard-0001-0001.pdf": hold})
            client = make_client(endpoint, concurrency=2, degraded_concurrency=2, shard_max_pages=1)
            client.state.record_failure("unavailable")  # 预置 degraded（上限 2）：第 0、1 份同时在飞，第 2 份排队
            holder["report"] = client.state.record_failure
            with spy_failures(client) as record:
                try:
                    task = asyncio.create_task(client.recognize_pdf(marker_pdf(3)))
                    await wait_until(lambda: client.state.level == "local")  # 别批上报 → degraded → local
                    await asyncio.sleep(0.01)
                    self.assertEqual(endpoint.names(), ["shard-0000-0000.pdf", "shard-0001-0001.pdf"])
                    self.assertEqual(client.state.inflight, 1)
                    go.set()
                    result = await task
                finally:
                    await client.aclose()
            return endpoint, client, result, record

        endpoint, client, result, record = asyncio.run(scenario())
        self.assertEqual(endpoint.names(), ["shard-0000-0000.pdf", "shard-0001-0001.pdf"], "第 2 份不得发出")
        self.assertEqual([p["page"] for p in result.pages], [1], "降档时在飞的第 1 份不打断、结果保留")
        self.assertEqual(failed_ranges(result), [(0, 0, "unavailable"), (2, 2, "unavailable")])
        self.assertIn("500", result.failed[0]["detail"])
        self.assertIn("local", result.failed[1]["detail"])
        self.assertEqual([f["reason"] for f in result.failed], ["http_5xx", "gate_local"])  # 排队份被闸门拒发：也是一种原因
        self.assertEqual(client.state.inflight, 0)
        # 批结束只记第 0 份的 500 这一次；第 2 份的闸门拒发不另记
        record.assert_called_once_with("unavailable")

    def test_demotion_to_degraded_applies_to_shards_not_yet_started(self):
        async def scenario():
            go = asyncio.Event()
            holder = {}

            async def hold(request, name):
                await go.wait()
                return await ok_from_upload(request, name)

            async def other_batch_reports_then_500(request, name):
                holder["state"].record_failure("unavailable")  # 别批上报：full → degraded（此处上限 1）
                return httpx.Response(500, text="boom")

            endpoint = FakeEndpoint({"shard-0000-0000.pdf": other_batch_reports_then_500,
                                     "shard-0001-0001.pdf": hold})
            client = make_client(endpoint, concurrency=2, degraded_concurrency=1, shard_max_pages=1)
            holder["state"] = client.state
            try:
                task = asyncio.create_task(client.recognize_pdf(marker_pdf(3)))
                await wait_until(lambda: client.state.level == "degraded")
                await asyncio.sleep(0.01)
                self.assertEqual(endpoint.names(), ["shard-0000-0000.pdf", "shard-0001-0001.pdf"],
                                 "降档后上限 1、第 1 份在飞：第 2 份必须排队等待")
                self.assertEqual(client.state.inflight, 1)
                go.set()
                result = await task
            finally:
                await client.aclose()
            return endpoint, result

        endpoint, result = asyncio.run(scenario())
        self.assertEqual(endpoint.names(),
                         ["shard-0000-0000.pdf", "shard-0001-0001.pdf", "shard-0002-0002.pdf"])
        self.assertLess(endpoint.events.index(("end", "shard-0001-0001.pdf")),
                        endpoint.events.index(("start", "shard-0002-0002.pdf")))
        self.assertEqual([p["page"] for p in result.pages], [1, 2])
        self.assertEqual(failed_ranges(result), [(0, 0, "unavailable")])

    def test_short_success_response_reports_missing_pages(self):
        async def scenario():
            pages = [{"index": 0, "text": "a", "finish_reason": "stop"},
                     {"index": 2, "text": "c", "finish_reason": "stop"},
                     {"index": 7, "text": "out-of-range", "finish_reason": "stop"}]
            endpoint = FakeEndpoint({"shard-0000-0002.pdf": reply_json({"page_count": 2, "pages": pages})})
            client = make_client(endpoint)
            try:
                result = await client.recognize_pdf(marker_pdf(3))
            finally:
                await client.aclose()
            return client, result

        client, result = asyncio.run(scenario())
        self.assertEqual([(p["page"], p["text"]) for p in result.pages], [(0, "a"), (2, "c")])
        self.assertEqual(failed_ranges(result), [(1, 1, "unavailable")])
        self.assertEqual(client.state.level, "full")

    def test_index_falls_back_to_position_when_omitted(self):
        async def scenario():
            pages = [{"text": "x", "finish_reason": "stop"}, {"text": "y", "finish_reason": "length"}]
            # page_offset=5 → 文件名 shard-0005-0006.pdf
            endpoint = FakeEndpoint({"shard-0005-0006.pdf": reply_json({"page_count": 2, "pages": pages})})
            client = make_client(endpoint)
            try:
                return await client.recognize_pdf(marker_pdf(2), page_offset=5)
            finally:
                await client.aclose()

        result = asyncio.run(scenario())
        self.assertEqual([(p["page"], p["text"], p["finish_reason"]) for p in result.pages],
                         [(5, "x", "stop"), (6, "y", "length")])
        self.assertEqual(result.failed, [])

    def test_zero_page_pdf_returns_empty_result_without_requests(self):
        async def scenario():
            endpoint = FakeEndpoint()
            client = make_client(endpoint)
            try:
                result = await client.recognize_pdf(ZERO_PAGE_PDF)
            finally:
                await client.aclose()
            return endpoint, result

        endpoint, result = asyncio.run(scenario())
        self.assertEqual((result.pages, result.failed), ([], []))
        self.assertEqual(endpoint.requests, [])

    def test_invalid_pdf_raises_before_any_request(self):
        async def scenario():
            endpoint = FakeEndpoint()
            client = make_client(endpoint)
            try:
                for bad in (b"not a pdf", b""):
                    with self.assertRaises(ValueError):
                        await client.recognize_pdf(bad)
            finally:
                await client.aclose()
            return endpoint

        endpoint = asyncio.run(scenario())
        self.assertEqual(endpoint.requests, [])

    def test_aclose_closes_underlying_http_client(self):
        client = OnlineOcrClient(API_KEY, ENDPOINT)
        self.assertFalse(client._http.is_closed)
        asyncio.run(client.aclose())
        self.assertTrue(client._http.is_closed)

    # ── Task 3 §5：供 main.py 补缺页的条目字段、畸形页文本、每批一行 INFO ───────────

    def test_non_string_page_text_counts_as_missing(self):
        # 页文本既不是 str 也不是 None（数字/列表）：按「未返回」处理——计入缺页区间，不进 pages；
        # 端点有响应，不计入降级。None 仍照旧回空串。
        async def scenario():
            pages = [{"index": 0, "text": 123, "finish_reason": "stop"},
                     {"index": 1, "text": ["a", "b"], "finish_reason": "stop"},
                     {"index": 2, "text": None, "finish_reason": "stop"},
                     {"index": 3, "text": "ok", "finish_reason": "stop"}]
            endpoint = FakeEndpoint({"shard-0000-0003.pdf": reply_json({"page_count": 4, "pages": pages})})
            client = make_client(endpoint)
            try:
                result = await client.recognize_pdf(marker_pdf(4))
            finally:
                await client.aclose()
            return client, result

        client, result = asyncio.run(scenario())
        self.assertEqual([(p["page"], p["text"]) for p in result.pages], [(2, ""), (3, "ok")])
        self.assertEqual(failed_ranges(result), [(0, 1, "unavailable")])
        self.assertIn("缺页", result.failed[0]["detail"])
        self.assertEqual((client.state.level, client.state.last_failure_at), ("full", None))

    def test_429_entry_carries_numeric_retry_after(self):
        # R-16：Retry-After 是纯数字 → 秒数（float）；缺失、HTTP-Date、非数字 → None
        cases = [("3", 3.0), ("0", 0.0), (None, None), ("Wed, 21 Oct 2015 07:28:00 GMT", None), ("soon", None)]
        for value, expected in cases:
            with self.subTest(retry_after=value):
                async def scenario():
                    headers = {"Retry-After": value} if value is not None else {}
                    endpoint = FakeEndpoint({"shard-0000-0000.pdf": reply(429, headers=headers, text="busy")})
                    client = make_client(endpoint, shard_max_pages=1)
                    try:
                        result = await client.recognize_pdf(marker_pdf(1))
                    finally:
                        await client.aclose()
                    return result

                entry = asyncio.run(scenario()).failed[0]
                self.assertEqual(entry["kind"], "rate_limit")
                self.assertIn("retry_after", entry)
                if expected is None:
                    self.assertIsNone(entry["retry_after"])
                else:
                    self.assertIsInstance(entry["retry_after"], float)
                    self.assertEqual(entry["retry_after"], expected)

    def test_timeout_entry_is_flagged_timed_out(self):
        async def scenario():
            async def hang(request, name):
                await asyncio.sleep(5)

            endpoint = FakeEndpoint({"shard-0000-0000.pdf": hang})
            client = make_client(endpoint, shard_max_pages=1, timeout_s=0.05)
            try:
                result = await client.recognize_pdf(marker_pdf(1))
            finally:
                await client.aclose()
            return result

        entry = asyncio.run(scenario()).failed[0]
        self.assertEqual(entry["kind"], "unavailable")
        self.assertIs(entry["timed_out"], True)

    def test_other_failure_kinds_carry_neither_timed_out_nor_retry_after(self):
        # 两个字段各只属于一种失败：传输错/5xx/429 都不是「超时」，补发等待只跟 429 走
        failures = {
            "transport": raises(httpx.ConnectError("[Errno 111] Connection refused")),
            "server_error": reply(503, text="down"),
            "rate_limit": reply(429, text="busy"),
        }
        for label, failure in failures.items():
            with self.subTest(failure=label):
                async def scenario():
                    endpoint = FakeEndpoint({"shard-0000-0000.pdf": failure})
                    client = make_client(endpoint, shard_max_pages=1)
                    try:
                        result = await client.recognize_pdf(marker_pdf(1))
                    finally:
                        await client.aclose()
                    return result

                entry = asyncio.run(scenario()).failed[0]
                self.assertNotIn("timed_out", entry)
                if label != "rate_limit":
                    self.assertNotIn("retry_after", entry)

    def _recognize_with_info_log(self, routes: dict, pages: int) -> tuple:
        """识别 pages 页并收集 online_ocr 的 INFO 行；返回 (INFO 行, client, result)。"""
        async def scenario():
            endpoint = FakeEndpoint(routes)
            client = make_client(endpoint, shard_max_pages=1)
            try:
                with self.assertLogs("online_ocr", level="INFO") as logs:
                    result = await client.recognize_pdf(marker_pdf(pages))
            finally:
                await client.aclose()
            return logs.output, client, result

        return asyncio.run(scenario())

    def test_recognize_logs_one_info_line_per_clean_batch(self):
        output, client, result = self._recognize_with_info_log({}, 3)
        self.assertEqual(result.failed, [])
        self.assertEqual(len(output), 1, output)  # 每批一行
        line = output[0]
        for fragment in ("[online-ocr] batch", "shards=3", "在线份数", "pages=3", "failed=0",
                         "degrade=none", "level=full", "elapsed="):
            self.assertIn(fragment, line)
        self.assertNotIn("MARK-", line)  # 只有计数与耗时，不记页文本

    def test_recognize_logs_one_info_line_per_failing_batch(self):
        routes = {"shard-0000-0000.pdf": reply(429, headers={"Retry-After": "3"}, text="busy"),
                  "shard-0002-0002.pdf": reply(500, text="boom")}
        output, client, result = self._recognize_with_info_log(routes, 4)
        self.assertEqual(len(result.failed), 2)
        batch = [line for line in output if "[online-ocr] batch shards=" in line]
        self.assertEqual(len(batch), 1, output)  # 每批一行 INFO；有失败时另有 F-2 的一行告警，此外没有别的
        self.assertEqual(len(output), 2, output)
        # 同批既有 429 又有 5xx：记的是 unavailable（降得深），档位停在 degraded（一批只记一次）
        for fragment in ("shards=4", "在线份数", "pages=2", "failed=2", "degrade=unavailable", "level=degraded"):
            self.assertIn(fragment, batch[0])

    # ── Task 3 §5 第 5 项：连接阶段单独超时 ───────────────────────────────────────

    def test_connect_stage_has_its_own_timeout(self):
        # 连接建立阶段单独 15 秒（连接卡住时不等单份总超时）；读 / 写 / 取连接仍是单份总超时
        client = make_client(FakeEndpoint(), timeout_s=90)
        timeout = client._http.timeout
        asyncio.run(client.aclose())
        self.assertEqual((timeout.connect, timeout.read, timeout.write, timeout.pool), (15.0, 90.0, 90.0, 90.0))
        self.assertEqual(online_ocr.CONNECT_TIMEOUT_S, 15.0)

    def test_connect_timeout_is_a_transport_error_not_a_timed_out_shard(self):
        # 连接阶段超时抛 httpx.ConnectTimeout（属 HTTPError）：按传输错误归入 unavailable、照常降档，不记 timed_out
        async def scenario():
            endpoint = FakeEndpoint({"shard-0000-0000.pdf": raises(httpx.ConnectTimeout("timed out"))})
            client = make_client(endpoint, shard_max_pages=1)
            try:
                result = await client.recognize_pdf(marker_pdf(1))
            finally:
                await client.aclose()
            return client, result

        client, result = asyncio.run(scenario())
        self.assertEqual(failed_ranges(result), [(0, 0, "unavailable")])
        self.assertNotIn("timed_out", result.failed[0])
        self.assertIn("ConnectTimeout", result.failed[0]["detail"])
        self.assertEqual((client.state.level, client.state.inflight), ("degraded", 0))


# ── 复读页补救：纯函数 ───────────────────────────────────────────────────────────

class RepeatTrimTest(unittest.TestCase):
    # 前缀末字「宜」≠ 循环段末字「。」：两者的周期边界不重叠，截断点恰在前缀之后
    PREFIX = "真实前缀：本项目为智慧水务平台建设，采购人系四川省水利发展集团有限公司，现委托代理机构组织采购事宜"

    def test_prefix_plus_loop_three_times_trims_to_prefix(self):
        text = self.PREFIX + REPEAT_LOOP * 3
        self.assertGreaterEqual(len(REPEAT_LOOP), REPEAT_MIN_LEN)
        self.assertEqual(find_repeat_loop_start(text), len(self.PREFIX))
        self.assertEqual(trim_repeat_loop(text), self.PREFIX)

    def test_prefix_tail_matching_loop_tail_is_cut_at_earliest_periodic_position(self):
        # 前缀以「。」收尾、循环段也以「。」收尾：从前缀末字起的 64 字窗口在每两个循环段之间照样出现——
        # 按规则「首个连续两次出现的片段」起点落在这里，前缀末字随循环段一起被截掉
        prefix = self.PREFIX + "。"
        self.assertEqual(find_repeat_loop_start(prefix + REPEAT_LOOP * 3), len(self.PREFIX))
        self.assertEqual(trim_repeat_loop(prefix + REPEAT_LOOP * 3), self.PREFIX)

    def test_text_without_loop_is_unchanged(self):
        text = "".join(f"第{i}条 在中华人民共和国境内进行招标投标活动，适用本法，任何单位不得违法限制。" for i in range(1, 6))
        self.assertGreater(len(text), 2 * REPEAT_MIN_LEN)
        self.assertIsNone(find_repeat_loop_start(text))
        self.assertEqual(trim_repeat_loop(text), text)

    def test_empty_text_stays_empty(self):
        self.assertEqual(trim_repeat_loop(""), "")
        self.assertIsNone(find_repeat_loop_start(""))

    def test_short_period_loop_is_still_detected(self):
        # 循环段本身 < 64 字：按 ≥64 的窗口看仍是「连续两次出现」→ 在起点截断（前缀为空）
        text = "第X条 投标人应当具备承担招标项目的能力。" * 20
        self.assertEqual(trim_repeat_loop(text), "")

    def test_short_phrase_repeated_in_genuine_text_is_not_a_loop(self):
        # 法条套话反复出现但不足 64 字：正常文本，不截
        text = "".join(f"第{i}条 在中华人民共和国境内进行招标投标活动，适用本法。" for i in range(1, 8))
        self.assertEqual(trim_repeat_loop(text), text)

    def test_loop_with_fewer_than_two_full_copies_is_not_cut(self):
        text = REPEAT_LOOP + REPEAT_LOOP[:30]  # 一次完整 + 一小截：谈不上「连续两次出现」
        self.assertEqual(trim_repeat_loop(text), text)


class LayoutMarkupTest(unittest.TestCase):
    def test_ref_box_prefixes_are_stripped_visible_text_kept(self):
        text = ("<｜ref｜>text<｜/ref｜><｜box｜>(1,2),(3,4)<｜/box｜>你好\n"
                "<｜ref｜>title<｜/ref｜><｜box｜>(5,6),(7,8)<｜/box｜>世界")
        self.assertEqual(strip_layout_markup(text), "你好\n世界")

    def test_ascii_bar_variant_and_stray_tokens_are_stripped(self):
        text = "<|ref|>text<|/ref|><|box｜>(1,2),(3,4)<|/box｜>残留<｜ref｜>孤立"
        self.assertEqual(strip_layout_markup(text), "残留孤立")

    def test_plain_text_unchanged(self):
        text = "第一条 为了规范招标投标活动。\n第二条 适用本法。"
        self.assertEqual(strip_layout_markup(text), text)


# ── 复读页补救链 ────────────────────────────────────────────────────────────────

class RemediateTest(unittest.TestCase):
    # R-11：重发在前、删废字兜底——复读页循环点之前的文本实测只有半页（中位 345 字），重发才拿得到整页；
    # 删废字不得抢先。只有两次重发都不成且调用方给了 text，才拿删废字的结果当「半页胜过空页」的兜底。
    PREFIX = RepeatTrimTest.PREFIX

    def test_rich_layout_resend_wins_over_non_empty_trim(self):
        # 删废字明明有结果，但版面重发成功：回来的是重发的完整文本，不是截断的半页
        endpoint = FakeEndpoint({"page-0007.pdf": reply_page("完整重发结果", "stop")})
        result, _ = asyncio.run(run_remediate(endpoint, page_no=7, text=self.PREFIX + REPEAT_LOOP * 3))
        self.assertEqual(result, {"page": 7, "text": "完整重发结果", "finish_reason": "stop",
                                  "remediation": "rich_layout", "incomplete": False})
        self.assertEqual(endpoint.names(), ["page-0007.pdf"])  # 版面重发成功即止，不发 PNG
        parts = multipart_parts(endpoint.requests[0])
        self.assertEqual(parts["purpose"], (None, None, b"rich_layout_recognition"))
        self.assertEqual(parts["file"][1], "application/pdf")
        self.assertEqual(page_markers(parts["file"][2]), ["MARK-0"])

    def test_png_resend_wins_over_non_empty_trim(self):
        endpoint = FakeEndpoint({"page-0007.pdf": reply_page("…", "length"),
                                 "page-0007.png": reply_page("完整图片结果", "stop")})
        result, _ = asyncio.run(run_remediate(endpoint, page_no=7, text=self.PREFIX + REPEAT_LOOP * 3))
        self.assertEqual(result, {"page": 7, "text": "完整图片结果", "finish_reason": "stop",
                                  "remediation": "png", "incomplete": False})
        self.assertEqual(endpoint.names(), ["page-0007.pdf", "page-0007.png"])

    def test_trim_is_last_resort_when_every_resend_fails(self):
        endpoint = FakeEndpoint({"page-0007.pdf": reply_page("…", "length"),
                                 "page-0007.png": reply_page("", "length"), **regions_loop(7)})
        result, _ = asyncio.run(run_remediate(endpoint, page_no=7, text=self.PREFIX + REPEAT_LOOP * 3))
        self.assertEqual(result, {"page": 7, "text": self.PREFIX, "finish_reason": "stop",
                                  "remediation": "trim", "incomplete": True})
        self.assertEqual(endpoint.names(), ["page-0007.pdf", "page-0007.png", "page-0007-strip-top.png",
                                            "page-0007-strip-bot.png", "page-0007-red-top.png", "page-0007-red-bot.png"],
                         "重发的每一步都发过了才轮到删废字")

    def test_no_loop_text_is_trim_fallback_as_is_when_resends_fail(self):
        text = "第一条 为了规范招标投标活动。第二条 本法适用于中华人民共和国境内的招标投标活动。第三条 任何单位和个人不得违法限制或者排斥本地区、本系统以外的法人参加投标。"
        endpoint = FakeEndpoint({"page-0007.pdf": reply_page("", "length"),
                                 "page-0007.png": reply_page("", "length"), **regions_loop(7)})
        result, _ = asyncio.run(run_remediate(endpoint, page_no=7, text=text))
        self.assertEqual(result, {"page": 7, "text": text, "finish_reason": "stop",
                                  "remediation": "trim", "incomplete": True})

    def test_trim_fallback_is_empty_when_text_is_pure_loop(self):
        # 纯循环、无前缀：删废字为空——半页也没有，交本机引擎
        endpoint = FakeEndpoint({"page-0007.pdf": reply_page("", "length"),
                                 "page-0007.png": reply_page("", "length"), **regions_loop(7)})
        with self.assertLogs("online_ocr", level="WARNING"):
            result, _ = asyncio.run(run_remediate(endpoint, page_no=7, text=REPEAT_LOOP * 4))
        self.assertIsNone(result)

    def test_png_render_failure_still_tries_trim_fallback(self):
        # 渲染不出 PNG 不能提前返回 None：删废字兜底可能还有半页
        endpoint = FakeEndpoint({"page-0007.pdf": reply_page("", "length")})
        with self.assertLogs("online_ocr", level="WARNING") as logs:
            result, _ = asyncio.run(run_remediate(endpoint, page_no=7, text=self.PREFIX + REPEAT_LOOP * 3,
                                                  page_pdf=ZERO_PAGE_PDF))
        self.assertEqual(result, {"page": 7, "text": self.PREFIX, "finish_reason": "stop",
                                  "remediation": "trim", "incomplete": True})
        self.assertEqual(endpoint.names(), ["page-0007.pdf"], "零页 PDF 渲染失败，PNG 不发")
        self.assertTrue(any("render failed" in line for line in logs.output), logs.output)

    # ── 转正整页、上下两条（整页重发两回都复读之后的第 ③ 步）────────────────────────

    def test_when_both_resends_loop_the_page_is_split_into_two_overlapping_strips(self):
        endpoint = FakeEndpoint({"page-0007.pdf": reply_page("…", "length"),
                                 "page-0007.png": reply_page("…", "length"),
                                 "page-0007-strip-top.png": reply_page("上半页结果", "stop"),
                                 "page-0007-strip-bot.png": reply_page("下半页结果", "stop")})
        result, _ = asyncio.run(run_remediate(endpoint, page_no=7))
        self.assertEqual(result, {"page": 7, "text": "上半页结果\n下半页结果", "finish_reason": "stop",
                                  "remediation": "strips", "incomplete": False})
        # 没判出转了：不发转正整页；两条各发一次就都成了：不发红通道
        self.assertEqual(endpoint.names(), ["page-0007.pdf", "page-0007.png",
                                            "page-0007-strip-top.png", "page-0007-strip-bot.png"])
        for request in endpoint.requests[2:]:
            self.assertEqual(str(request.url), ENDPOINT)
            self.assertEqual(request.headers["authorization"], f"Bearer {API_KEY}")
            parts = multipart_parts(request)
            self.assertEqual(set(parts), {"purpose", "file"})          # 仍只两个字段
            self.assertEqual(parts["purpose"][2], b"text_recognition")
            self.assertEqual(parts["file"][1], "image/png")
        with pymupdf.open(stream=marker_pdf(1), filetype="pdf") as source:
            width, height = source[0].rect.width, source[0].rect.height
        scale = REMEDIATE_PNG_DPI / 72
        top, bottom = (page_pixels(r) for r in endpoint.requests[2:])
        for strip in (top, bottom):
            self.assertAlmostEqual(strip[0] / width, scale, delta=0.01)            # 宽同整页
            self.assertAlmostEqual(strip[1] / height, scale * 0.55, delta=0.01)    # 高度是整页的 55%：中间重叠一成
            self.assertEqual(strip[2], 3)

    def test_a_looping_strip_is_resent_once_as_its_red_channel(self):
        endpoint = FakeEndpoint({"page-0007.pdf": reply_page("…", "length"),
                                 "page-0007.png": reply_page("…", "length"),
                                 "page-0007-strip-top.png": reply_page("…", "length"),
                                 "page-0007-strip-bot.png": reply_page("下半页结果", "stop"),
                                 "page-0007-red-top.png": reply_page("上半页结果", "stop")})
        result, _ = asyncio.run(run_remediate(endpoint, page_no=7))
        self.assertEqual(result, {"page": 7, "text": "上半页结果\n下半页结果", "finish_reason": "stop",
                                  "remediation": "strips_red", "incomplete": False})
        self.assertEqual(endpoint.names(), ["page-0007.pdf", "page-0007.png", "page-0007-strip-top.png",
                                            "page-0007-strip-bot.png", "page-0007-red-top.png"],
                         "下条原样就认出来了：不再发它的红通道")
        plain, red = (page_pixels(r) for r in (endpoint.requests[2], endpoint.requests[4]))
        self.assertEqual((plain[0], plain[1]), (red[0], red[1]), "红通道那一张盖住同一块")
        self.assertEqual(red[2], 1)                                               # 红通道是灰度图

    def test_a_sideways_page_is_turned_and_resent_whole_before_the_strips(self):
        notes = {}
        endpoint = FakeEndpoint({"page-0007.pdf": reply_page("…", "length"),
                                 "page-0007.png": reply_page("…", "length"),
                                 "page-0007-upright.png": reply_page("转正后的结果", "stop")})
        result, _ = asyncio.run(run_remediate(endpoint, page_no=7, orient=turned(90), notes=notes))
        self.assertEqual(result, {"page": 7, "text": "转正后的结果", "finish_reason": "stop",
                                  "remediation": "upright", "incomplete": False})
        self.assertEqual(endpoint.names(), ["page-0007.pdf", "page-0007.png", "page-0007-upright.png"],
                         "转正后整页认出来了：不再切两条")
        self.assertEqual(notes, {"rotation": 90, "partial": []})
        with pymupdf.open(stream=marker_pdf(1), filetype="pdf") as source:
            width, height = source[0].rect.width, source[0].rect.height
        scale = REMEDIATE_PNG_DPI / 72
        sent = page_pixels(endpoint.requests[2])
        self.assertAlmostEqual(sent[0] / height, scale, delta=0.01)              # 宽高对调
        self.assertAlmostEqual(sent[1] / width, scale, delta=0.01)

    def test_when_the_turned_page_still_loops_the_strips_are_cut_from_it(self):
        notes = {}
        endpoint = FakeEndpoint({"page-0007.pdf": reply_page("…", "length"),
                                 "page-0007.png": reply_page("…", "length"),
                                 "page-0007-upright.png": reply_page("…", "length"),
                                 "page-0007-strip-top.png": reply_page("上半页结果", "stop"),
                                 "page-0007-strip-bot.png": reply_page("下半页结果", "stop")})
        result, _ = asyncio.run(run_remediate(endpoint, page_no=7, orient=turned(90), notes=notes))
        self.assertEqual((result["remediation"], result["incomplete"]), ("strips", False))
        self.assertEqual(notes, {"rotation": 90, "partial": []})
        self.assertEqual(endpoint.names(), ["page-0007.pdf", "page-0007.png", "page-0007-upright.png",
                                            "page-0007-strip-top.png", "page-0007-strip-bot.png"])
        with pymupdf.open(stream=marker_pdf(1), filetype="pdf") as source:
            width, height = source[0].rect.width, source[0].rect.height
        top = page_pixels(endpoint.requests[3])
        self.assertAlmostEqual(top[0] / height, REMEDIATE_PNG_DPI / 72, delta=0.01)   # 条是按转正后的页切的
        self.assertAlmostEqual(top[1] / width, REMEDIATE_PNG_DPI / 72 * 0.55, delta=0.01)

    def test_the_turn_and_the_strip_that_came_back_are_left_for_the_local_engine(self):
        # 上条认出来了、下条两种形态都复读：这一页在线没救回——转了多少度、上条读到的文字留给本机多路
        for degrees in (0, 180):
            with self.subTest(turn=degrees):
                notes = {}
                routes = {"page-0007.pdf": reply_page("…", "length"), "page-0007.png": reply_page("…", "length"),
                          "page-0007-strip-top.png": reply_page("上半页结果", "stop"),
                          "page-0007-strip-bot.png": reply_page("…", "length"),
                          "page-0007-red-bot.png": reply_page("…", "length")}
                if degrees:
                    routes["page-0007-upright.png"] = reply_page("…", "length")
                result, _ = asyncio.run(run_remediate(FakeEndpoint(routes), page_no=7, orient=turned(degrees),
                                                      notes=notes, text=self.PREFIX + REPEAT_LOOP * 3))
                self.assertEqual(result["remediation"], "trim")
                self.assertEqual(result["incomplete"], True)
                self.assertEqual(notes, {"rotation": degrees, "partial": ["上半页结果"]})

    def test_an_orientation_detector_that_fails_means_no_turn(self):
        async def broken(_image):
            raise RuntimeError("detector down")

        notes = {}
        endpoint = FakeEndpoint({"page-0007.pdf": reply_page("…", "length"), "page-0007.png": reply_page("…", "length"),
                                 **{f"page-0007-{suffix}.png": reply_page("", "length") for suffix in REGION_SUFFIXES}})
        with self.assertLogs("region_rescue", level="WARNING") as logs:
            result, _ = asyncio.run(run_remediate(endpoint, page_no=7, text=self.PREFIX + REPEAT_LOOP * 3,
                                                  orient=broken, notes=notes))
        self.assertEqual(result["remediation"], "trim")
        self.assertEqual(notes, {"rotation": 0, "partial": []})
        self.assertNotIn("page-0007-upright.png", endpoint.names())
        self.assertTrue(any("orientation" in line and "RuntimeError" in line for line in logs.output), logs.output)

    def test_rich_layout_length_then_png_resend_recovers(self):
        endpoint = FakeEndpoint({"page-0007.pdf": reply_page("…", "length"),
                                 "page-0007.png": reply_page("图片重发结果", "stop")})
        result, _ = asyncio.run(run_remediate(endpoint, page_no=7))  # 不带 text：重发不成也没有兜底
        self.assertEqual(result, {"page": 7, "text": "图片重发结果", "finish_reason": "stop",
                                  "remediation": "png", "incomplete": False})
        # 两次请求：同端点、同鉴权、恰好两个字段；第二次是 200 DPI 的 PNG 单页、用途回到 text_recognition
        self.assertEqual(endpoint.names(), ["page-0007.pdf", "page-0007.png"])
        parts = [multipart_parts(r) for r in endpoint.requests]
        for request, part in zip(endpoint.requests, parts):
            self.assertEqual(str(request.url), ENDPOINT)
            self.assertEqual(request.headers["authorization"], f"Bearer {API_KEY}")
            self.assertEqual(set(part), {"purpose", "file"})
        self.assertEqual([p["purpose"][2] for p in parts], [b"rich_layout_recognition", b"text_recognition"])
        self.assertEqual([p["file"][1] for p in parts], ["application/pdf", "image/png"])
        png = pymupdf.Pixmap(parts[1]["file"][2])  # 非法 PNG 在此抛错
        self.assertEqual(png.n, 3)
        source = pymupdf.open(stream=marker_pdf(1), filetype="pdf")  # 与源页尺寸对照：像素/点 ≈ dpi/72
        try:
            rect = source[0].rect
        finally:
            source.close()
        self.assertAlmostEqual(png.width / rect.width, REMEDIATE_PNG_DPI / 72, delta=0.01)
        self.assertAlmostEqual(png.height / rect.height, REMEDIATE_PNG_DPI / 72, delta=0.01)

    def test_rich_layout_stop_with_zero_chars_is_not_recovered(self):
        # 版面端点实测会回 finish_reason=stop 却零字符：只看 finish_reason 不够
        endpoint = FakeEndpoint({"page-0007.pdf": reply_page("", "stop"),
                                 "page-0007.png": reply_page("图片结果", "stop")})
        result, _ = asyncio.run(run_remediate(endpoint, page_no=7))
        self.assertEqual(result["text"], "图片结果")
        self.assertEqual(result["remediation"], "png")
        self.assertIs(result["incomplete"], False)
        self.assertEqual(endpoint.names(), ["page-0007.pdf", "page-0007.png"])

    def test_layout_markup_is_stripped_from_rich_layout_text(self):
        endpoint = FakeEndpoint({"page-0007.pdf": reply_page(
            "<｜ref｜>text<｜/ref｜><｜box｜>(1,2),(3,4)<｜/box｜>你好<｜ref｜>text<｜/ref｜><｜box｜>(5,6),(7,8)<｜/box｜>世界", "stop")})
        result, _ = asyncio.run(run_remediate(endpoint, page_no=7))
        self.assertEqual(result["text"], "你好世界")
        self.assertEqual(result["remediation"], "rich_layout")
        self.assertIs(result["incomplete"], False)
        self.assertEqual(endpoint.names(), ["page-0007.pdf"])

    def test_markup_only_layout_response_counts_as_empty(self):
        endpoint = FakeEndpoint({"page-0007.pdf": reply_page("<｜ref｜>text<｜/ref｜><｜box｜>(1,2),(3,4)<｜/box｜>", "stop"),
                                 "page-0007.png": reply_page("图片结果", "stop")})
        result, _ = asyncio.run(run_remediate(endpoint, page_no=7))
        self.assertEqual((result["text"], result["remediation"], result["incomplete"]), ("图片结果", "png", False))

    def test_exhausted_returns_none(self):
        endpoint = FakeEndpoint({"page-0007.pdf": reply_page("", "length"),
                                 "page-0007.png": reply_page("", "length"), **regions_loop(7)})
        with self.assertLogs("online_ocr", level="WARNING") as logs:
            result, client = asyncio.run(run_remediate(endpoint, page_no=7))
        self.assertIsNone(result)
        self.assertEqual(endpoint.names(), ["page-0007.pdf", "page-0007.png", "page-0007-strip-top.png",
                                            "page-0007-strip-bot.png", "page-0007-red-top.png", "page-0007-red-bot.png"])
        self.assertEqual(client.state.level, "full")
        self.assertTrue(any("all steps failed" in line and "page=7" in line for line in logs.output), logs.output)

    # ── 补救时间预算（R-30）：过了预算不再发补救请求，没救回的页照旧落本机 ─────────────

    @staticmethod
    def run_with_budget(endpoint: FakeEndpoint, budget, text=None):
        """对一页跑补救链，带预算；返回 (结果, 没发的请求数)。"""
        async def scenario():
            client = make_client(endpoint)
            try:
                return await remediate_length_page(client, marker_pdf(1), 7, text=text, budget=budget), budget.skipped
            finally:
                await client.aclose()
        return asyncio.run(scenario())

    def test_a_spent_budget_sends_nothing(self):
        # 接口那头的批超时是 900 秒：预算用完之后接着发，只会让整批超时后被重发一遍、重复计费
        budget = online_ocr.RescueBudget(30)
        budget.deadline = time.monotonic() - 1  # 预算已经用完
        endpoint = FakeEndpoint({"page-0007.pdf": reply_page("版面重发结果", "stop")})
        with self.assertLogs("online_ocr", level="INFO") as logs:
            result, skipped = self.run_with_budget(endpoint, budget)
        self.assertIsNone(result, "预算用完：这一页没有救回，交本机")
        self.assertEqual(endpoint.names(), [], "补救链一步都不发")
        self.assertEqual(skipped, 6, "没发的请求：版面重发、图片重发、上下两条、两条红通道")
        self.assertEqual(sum("not sent (rescue budget exhausted)" in line for line in logs.output), 6, logs.output)

    def test_the_trim_fallback_still_works_once_the_budget_is_spent(self):
        # 删废字不发请求：预算用完也照做（半页胜过空页）
        budget = online_ocr.RescueBudget(30)
        budget.deadline = time.monotonic() - 1
        endpoint = FakeEndpoint()
        with self.assertLogs("online_ocr", level="INFO"):
            result, _skipped = self.run_with_budget(endpoint, budget, text=self.PREFIX + REPEAT_LOOP * 3)
        self.assertEqual(result, {"page": 7, "text": self.PREFIX, "finish_reason": "stop",
                                  "remediation": "trim", "incomplete": True})
        self.assertEqual(endpoint.names(), [])

    def test_once_the_budget_runs_out_no_further_step_is_sent(self):
        async def slow(request, name):
            await asyncio.sleep(0.3)
            return page_response("…", "length")

        endpoint = FakeEndpoint({"page-0007.pdf": slow})
        budget = online_ocr.RescueBudget(0.2)
        result, skipped = self.run_with_budget(endpoint, budget)
        self.assertIsNone(result)
        self.assertEqual(endpoint.names(), ["page-0007.pdf"], "第一步发出时预算还在；它回来时预算已过，后面五步都不发")
        self.assertEqual(skipped, 5)

    def test_no_budget_or_a_zero_one_keeps_the_whole_chain(self):
        for seconds in (None, 0):
            with self.subTest(seconds=seconds):
                endpoint = FakeEndpoint({"page-0007.pdf": reply_page("…", "length"),
                                         "page-0007.png": reply_page("…", "length"), **regions_loop(7)})
                with self.assertLogs("online_ocr", level="WARNING"):
                    result, skipped = self.run_with_budget(endpoint, online_ocr.RescueBudget(seconds))
                self.assertIsNone(result)
                self.assertEqual(len(endpoint.names()), 6, endpoint.names())
                self.assertEqual(skipped, 0)

    def test_the_budget_starts_counting_when_it_is_made(self):
        before = time.monotonic()
        budget = online_ocr.RescueBudget(30)
        self.assertAlmostEqual(budget.deadline - before, 30, delta=1)
        self.assertFalse(budget.exhausted())
        self.assertIsNone(online_ocr.RescueBudget(0).deadline)
        self.assertIsNone(online_ocr.RescueBudget(None).deadline)

    def test_429_or_transport_error_in_remediation_moves_to_next_step(self):
        failures = {
            "429": reply(429, text="busy"),
            "transport": raises(httpx.ConnectError("[Errno 111] Connection refused")),
            "read_timeout": raises(httpx.ReadTimeout("read timed out")),
        }
        for label, failure in failures.items():
            with self.subTest(step_failure=label):
                endpoint = FakeEndpoint({"page-0007.pdf": failure,
                                         "page-0007.png": reply_page("图片结果", "stop")})
                result, client = asyncio.run(run_remediate(endpoint, page_no=7))
                self.assertEqual((result["text"], result["remediation"]), ("图片结果", "png"))
                self.assertEqual(client.state.level, "full")
                self.assertIsNone(client.state.last_failure_at)  # 页级重试不是端点健康的独立证据

    def test_every_step_failing_returns_none_without_raising_or_degrading(self):
        async def scenario():
            endpoint = FakeEndpoint({"page-0007.pdf": raises(httpx.ConnectError("refused")),
                                     "page-0007.png": reply(429, text="busy"),
                                     "page-0007-strip-top.png": raises(httpx.ReadTimeout("timed out")),
                                     "page-0007-strip-bot.png": reply(429, text="busy"),
                                     "page-0007-red-top.png": raises(httpx.ConnectError("refused")),
                                     "page-0007-red-bot.png": reply(503, text="down")})
            client = make_client(endpoint)
            with spy_failures(client) as record, self.assertLogs("online_ocr", level="WARNING"):
                try:
                    result = await remediate_length_page(client, marker_pdf(1), 7)
                finally:
                    await client.aclose()
            return result, client, record

        result, client, record = asyncio.run(scenario())
        self.assertIsNone(result)
        record.assert_not_called()
        self.assertEqual(client.state.level, "full")

    def test_timeout_in_remediation_moves_to_next_step(self):
        async def hang(request, name):
            await asyncio.sleep(5)

        endpoint = FakeEndpoint({"page-0007.pdf": hang, "page-0007.png": reply_page("图片结果", "stop")})
        started = time.monotonic()
        result, _ = asyncio.run(run_remediate(endpoint, page_no=7, timeout_s=0.05))
        self.assertLess(time.monotonic() - started, 1.0)
        self.assertEqual(result["remediation"], "png")

    def test_remediation_concurrency_capped_at_three(self):
        # 补救请求限并发 3：不占主批 12 路的预算（账号上限 15）
        self.assertEqual(REMEDIATE_MAX_CONCURRENCY, 3)
        self.assertEqual(DEFAULT_FULL_CONCURRENCY + REMEDIATE_MAX_CONCURRENCY, 15)

        async def scenario():
            go = asyncio.Event()
            inflight = {"now": 0, "max": 0}

            async def hold(request, name):
                inflight["now"] += 1
                inflight["max"] = max(inflight["max"], inflight["now"])
                await go.wait()
                inflight["now"] -= 1
                return page_response(name, "stop")

            endpoint = FakeEndpoint({f"page-{i:04d}.pdf": hold for i in range(6)})
            client = make_client(endpoint)
            try:
                tasks = [asyncio.create_task(remediate_length_page(client, marker_pdf(1), i)) for i in range(6)]
                await wait_until(lambda: len(endpoint.requests) == 3)
                await asyncio.sleep(0.01)  # 再让出几轮：第 4 份必须还在排队
                self.assertEqual(len(endpoint.requests), 3)
                go.set()
                results = await asyncio.gather(*tasks)
            finally:
                await client.aclose()
            return endpoint, results, inflight["max"], client.state.inflight

        endpoint, results, peak, inflight = asyncio.run(scenario())
        self.assertEqual(peak, 3)
        self.assertEqual(len(endpoint.requests), 6)
        self.assertEqual([r["remediation"] for r in results], ["rich_layout"] * 6)
        self.assertEqual(sorted(r["page"] for r in results), list(range(6)))
        self.assertEqual(inflight, 0, "补救请求不计入主批在飞数")

    # ── Task 3 §5：单页响应的页文本非字符串 ────────────────────────────────────────

    def test_non_string_text_in_single_page_response_counts_as_malformed(self):
        # text 既不是 str 也不是 None（数字/列表/对象）：与畸形响应同待——本步不成，走下一步；不原样外传
        for bad in (123, ["a"], {"text": "a"}):
            with self.subTest(text=bad):
                body = {"page_count": 1, "pages": [{"index": 0, "text": bad, "finish_reason": "stop"}]}
                endpoint = FakeEndpoint({"page-0007.pdf": reply_json(body),
                                         "page-0007.png": reply_page("图片结果", "stop")})
                result, _ = asyncio.run(run_remediate(endpoint, page_no=7))
                self.assertEqual((result["text"], result["remediation"]), ("图片结果", "png"))

    def test_non_string_text_exhausts_chain_when_nothing_else_works(self):
        # 两次重发都回非字符串、原文本又是纯循环（删废字为空）：全败 → None，交本机引擎
        body = {"page_count": 1, "pages": [{"index": 0, "text": 42, "finish_reason": "stop"}]}
        endpoint = FakeEndpoint({"page-0007.pdf": reply_json(body), "page-0007.png": reply_json(body), **regions_loop(7)})
        with self.assertLogs("online_ocr", level="WARNING"):
            result, _ = asyncio.run(run_remediate(endpoint, page_no=7, text=REPEAT_LOOP * 4))
        self.assertIsNone(result)

    # ── F-2：补救路径的日志不含响应体 ─────────────────────────────────────────────

    def test_remediation_logs_non_2xx_as_status_only_with_retry_after_seconds_for_429(self):
        # 非 2xx 只记 HTTP 状态码（429 另记 Retry-After 的秒数）——不记响应体：鉴权失败时是服务商的错误体，
        # 可能带回显的密钥片段
        cases = [({"Retry-After": "3"}, "HTTP 429, Retry-After=3s"),
                 ({}, "HTTP 429, Retry-After=-"),  # 没给
                 ({"Retry-After": "Wed, 21 Oct 2015 07:28:00 GMT"}, "HTTP 429, Retry-After=-")]  # 不是秒数
        for headers, expected in cases:
            with self.subTest(headers=headers):
                endpoint = FakeEndpoint({"page-0007.pdf": reply(429, headers=headers, text="SENTINEL-RATE-LIMIT-BODY"),
                                         "page-0007.png": reply_page("图片结果", "stop")})
                with self.assertLogs("online_ocr", level="INFO") as logs:
                    result, _ = asyncio.run(run_remediate(endpoint, page_no=7))
                self.assertIn(f"rich_layout resend failed ({expected})", logs.output[0], logs.output)
                self.assertNotIn("SENTINEL", "\n".join(logs.output))
        endpoint = FakeEndpoint({"page-0007.pdf": reply(401, json={"error": {"message": "SENTINEL-AUTH-BODY"}}),
                                 "page-0007.png": reply_page("图片结果", "stop")})
        with self.assertLogs("online_ocr", level="INFO") as logs:
            result, _ = asyncio.run(run_remediate(endpoint, page_no=7))
        self.assertIn("rich_layout resend failed (HTTP 401)", logs.output[0], logs.output)
        self.assertNotIn("SENTINEL", "\n".join(logs.output))

    def test_remediation_logs_malformed_2xx_as_payload_shape_only(self):
        # 畸形 2xx 只记载荷的形状（类型名、键在不在），不记内容——识别响应体里可能就是页文本
        shapes = [
            (reply(200, text="<html>SENTINEL-HTML-BODY</html>"), "not JSON"),
            (reply_json(["SENTINEL-LIST-BODY"]), "payload is list"),
            (reply_json({"echo": "SENTINEL-NO-PAGES"}), "pages missing"),
            (reply_json({"pages": "SENTINEL-PAGES-STRING"}), "pages is str"),
            (reply_json({"pages": []}), "pages is empty"),
            (reply_json({"pages": [7]}), "pages[0] is int"),
            (reply_json({"pages": [{"index": 0, "text": 123}]}), "pages[0].text is int"),
        ]
        for route, shape in shapes:
            with self.subTest(shape=shape):
                endpoint = FakeEndpoint({"page-0007.pdf": route, "page-0007.png": reply_page("图片结果", "stop")})
                with self.assertLogs("online_ocr", level="INFO") as logs:
                    result, _ = asyncio.run(run_remediate(endpoint, page_no=7))
                self.assertEqual(result["remediation"], "png")
                malformed = [line for line in logs.output if "malformed response" in line]
                self.assertEqual(len(malformed), 1, logs.output)
                self.assertIn(f"rich_layout malformed response ({shape})", malformed[0])
                self.assertNotIn("SENTINEL", "\n".join(logs.output))


# ── 上传用子 PDF（R-52）─────────────────────────────────────────────────────────
#
# 上传到在线端点的每一份 PDF 都由 build_upload_pdf 重建：分份（_split_doc）、main.py 第一轮的子 PDF（_sub_pdf）、
# 复读页补救的单页子 PDF（同一个 _sub_pdf，直接上传）三个上传点都只经它。下面这份「什么都带」的源 PDF 两处用：
# 本模块直接调 build_upload_pdf 逐类看注释的去留；test_main 经整条 /ocr 看端点实际收到的字节。

# 两处文件内容用不可压缩的随机串：MuPDF 存内嵌文件流时不可压缩的才原样存，压缩流里「原始字节查不到」说明不了什么
ATTACHMENT_BYTES = b"SENTINEL-PAGE-ATTACHMENT-BYTES" + os.urandom(2600)
ASSOCIATED_BYTES = b"SENTINEL-ASSOCIATED-FILE-BYTES" + os.urandom(600)
# 表单字典上的 XFA：整份表单的 XML 定义。存成压缩流——按原始字节在上传件里搜不到它，要打开读流才查得出
XFA_BYTES = (b'<?xml version="1.0"?><xdp xmlns="http://ns.adobe.com/xdp/"><template><form><fields>'
             b'<text name="SENTINEL-FORM-XFA"><value>SENTINEL-FORM-XFA-VALUE</value></text></fields></form></template></xdp>')
# 整条不带的多媒体等类型（Subtype 名），源 PDF 第 1 页上各放一条。Cobalt 是 PDF 规范里没有的类型——不认识的类型默认不带
DROPPED_SUBTYPES = (
    "Popup", "Screen", "Sound", "Movie", "RichMedia", "3D",
    "Projection", "Watermark", "PrinterMark", "TrapNet", "Cobalt",
)
# 第 1 页上留下可见笔迹的批注：(PyMuPDF 添加方法, Subtype 名, 参数)，顺序即页面上注释的顺序（表单字段排在它们前面）
PAGE_MARKS = (
    ("highlight_annot", "Highlight", (pymupdf.Rect(72, 80, 240, 100),)),
    ("underline_annot", "Underline", (pymupdf.Rect(72, 106, 240, 120),)),
    ("squiggly_annot", "Squiggly", (pymupdf.Rect(72, 126, 240, 140),)),
    ("strikeout_annot", "StrikeOut", (pymupdf.Rect(72, 146, 240, 160),)),
    ("caret_annot", "Caret", (pymupdf.Point(300, 171),)),
    ("stamp_annot", "Stamp", (pymupdf.Rect(400, 160, 460, 210),)),
    ("ink_annot", "Ink", ([[(72.0, 222.0), (120.0, 232.0), (160.0, 218.0)]],)),
    ("line_annot", "Line", (pymupdf.Point(72, 250), pymupdf.Point(200, 270))),
    ("rect_annot", "Square", (pymupdf.Rect(72, 280, 180, 340),)),
    ("circle_annot", "Circle", (pymupdf.Rect(220, 280, 330, 340),)),
    ("polygon_annot", "Polygon", ([pymupdf.Point(360, 340), pymupdf.Point(420, 350), pymupdf.Point(440, 300)],)),
    ("polyline_annot", "PolyLine", ([pymupdf.Point(72, 370), pymupdf.Point(140, 390), pymupdf.Point(200, 360)],)),
    ("redact_annot", "Redact", (pymupdf.Rect(72, 400, 300, 430),)),
)
MARKUP_SUBTYPES = tuple(subtype for _, subtype, _ in PAGE_MARKS) + ("FreeText",)
# 三页各一个表单字段的填写值；三个字段同属一个上级字段 group
FIELD_VALUES = ("FORM-VALUE-KEEP", "SIBLING-VALUE-PAGE-2", "SIBLING-VALUE-PAGE-3")
# 不显示的东西：带隐藏注释标志的自由文本（Invisible、Hidden、NoView 各一条，都有外观流——文字画在外观流里）、注释标志
# Hidden 的表单字段。另有一个字段标志 /Ff 值 2 的字段：那是 Required（必填），不是隐藏位，它正常显示
HIDDEN_FREETEXTS = (
    (0x1, "SENTINEL-HIDDEN-FREETEXT-INVISIBLE-TEXT"),
    (0x2, "SENTINEL-HIDDEN-FREETEXT-HIDDEN-TEXT"),
    (0x20, "SENTINEL-HIDDEN-FREETEXT-NOVIEW-TEXT"),
)
HIDDEN_FIELD_VALUE = "SENTINEL-HIDDEN-FIELD-VALUE"
REQUIRED_FIELD_VALUE = "REQUIRED-FIELD-VALUE-KEEP"
# 上面两个字段在各自页上的位置（第 1 页的隐藏字段、第 2 页的必填字段），周围没有别的注释
HIDDEN_FIELD_RECT = pymupdf.Rect(430, 540, 580, 570)
REQUIRED_FIELD_RECT = pymupdf.Rect(72, 500, 400, 530)
FIELD_RECT = pymupdf.Rect(72, 560, 400, 590)  # 三页上各一个的兄弟字段（字段名 leaf1、leaf2、leaf3）在页上的位置
# 第 1 页右下角那张带哨兵 JPEG（图片流里的附属信息也不该外发，见 UploadImageStreamTest）的位置。这一块没有别的注释：
# 隐藏字段在 (430, 540)–(580, 570)，Acrobat 写法的那条便签在 (540, 742)–(560, 762)（PDF 坐标 [540 80 560 100]，左上原点），
# 所以右边只到 530
PAGE_IMAGE_RECT = pymupdf.Rect(430, 600, 530, 820)
# 签名域两个，都在第 1 页：一个 /FT /Sig 写在字段自己身上、签名值 /V 是签名字典；一个 /FT /Sig 写在上级字段上
# （自己没有 /FT）、签名值是一个流。签章图样在它们的外观流里（画着 SEAL-AP-KEEP）
SIGNATURE_RECTS = (pymupdf.Rect(400, 200, 560, 260), pymupdf.Rect(400, 280, 560, 340))
# 页面上看不见、不该随任何一次上传外发的哨兵（名字 → 字节）。全用 ASCII：PDF 的文字串原样落盘，非 ASCII 会被转义，
# 按原始字节就找不到
UPLOAD_LEAKS = {
    # 文档元数据与文档级内嵌文件
    "doc-author": b"SENTINEL-DOC-AUTHOR",
    "doc-title": b"SENTINEL-DOC-TITLE",
    "doc-keywords": b"SENTINEL-DOC-KEYWORDS",
    "doc-embedded-name": b"SENTINEL-DOC-EMBEDDED.xlsx",
    "doc-embedded-bytes": b"SENTINEL-DOC-EMBEDDED-BYTES",
    # 便签的正文与批注人：Acrobat 写法直接写在便签上，PyMuPDF 写法放在配套的 Popup 上
    "note-text": b"SENTINEL-NOTE-TEXT",
    "note-author": b"SENTINEL-NOTE-AUTHOR",
    "popup-note-text": b"SENTINEL-NOTE-POPUP-TEXT",
    "popup-note-author": b"SENTINEL-NOTE-POPUP-AUTHOR",
    # 链接注释里的外链地址
    "link-uri": b"SENTINEL-LINK-URI.example.invalid/secret",
    # 挂在页面上的文件附件：文件名、文件内容、说明
    "page-attachment-name": b"SENTINEL-PAGE-ATTACHMENT.bin",
    "page-attachment-bytes": ATTACHMENT_BYTES,
    "page-attachment-description": b"SENTINEL-PAGE-ATTACHMENT-DESCRIPTION",
    # 留下来的那条高亮批注上另外挂的看不见的信息（批注文字、批注人见下面按类型的循环）
    "highlight-subject": b"SENTINEL-HIGHLIGHT-SUBJECT",
    "highlight-richtext": b"SENTINEL-HIGHLIGHT-RICHTEXT",
    "highlight-popup-caption": b"SENTINEL-HIGHLIGHT-POPUP-CAPTION",
    "highlight-modified": b"SENTINEL-HIGHLIGHT-M",
    "highlight-tooltip": b"SENTINEL-HIGHLIGHT-TU",
    "highlight-tm": b"SENTINEL-HIGHLIGHT-TM",
    "highlight-created": b"SENTINEL-HIGHLIGHT-CREATIONDATE",
    "highlight-moddate": b"SENTINEL-HIGHLIGHT-MODDATE",
    "highlight-action": b"SENTINEL-HIGHLIGHT-ACTION",
    "highlight-script": b"SENTINEL-HIGHLIGHT-SCRIPT",
    # 对便签的一条回复（另一条高亮批注，带回复关系 /IRT）：重建时 PyMuPDF 就不带它，将来带了也不许带它的批注文字
    "reply-comment": b"SENTINEL-REPLY-COMMENT",
    "reply-author": b"SENTINEL-REPLY-AUTHOR",
    # 留下来的自由文本上的批注人、悬浮说明、主题、时间
    "freetext-author": b"SENTINEL-FREETEXT-AUTHOR",
    "freetext-tooltip": b"SENTINEL-FREETEXT-TOOLTIP",
    "freetext-subject": b"SENTINEL-FREETEXT-SUBJECT",
    "freetext-modified": b"SENTINEL-FREETEXT-M",
    "no-appearance-freetext-author": b"SENTINEL-FREETEXT-NOAP-AUTHOR",
    "no-appearance-freetext-tooltip": b"SENTINEL-FREETEXT-NOAP-TOOLTIP",
    # 隐藏起来的自由文本的正文：类型在白名单里，但它不显示。一条没有外观流（正文在 /Contents 里），
    # 三条有外观流（文字画在外观流里，去掉 /Contents 拦不住）
    "hidden-freetext-text": b"SENTINEL-HIDDEN-FREETEXT-TEXT",
    "hidden-freetext-invisible-text": HIDDEN_FREETEXTS[0][1].encode(),
    "hidden-freetext-hidden-text": HIDDEN_FREETEXTS[1][1].encode(),
    "hidden-freetext-noview-text": HIDDEN_FREETEXTS[2][1].encode(),
    # 注释标志 Hidden 的表单字段：填写值（外观流里画的也是它）
    "hidden-field-value": HIDDEN_FIELD_VALUE.encode(),
    # 签名域的签名值 /V——签名字典与签名流里的签署人、签署时间、原因、地点、联系方式、令牌；字段上的种子值 /SV、
    # 缺省值 /DV（留下的文本字段、它的上级字段、签名域上各放一个）
    "signature-signer": b"SENTINEL-SIGNATURE-SIGNER",
    "signature-time": b"SENTINEL-SIGNATURE-TIME",
    "signature-reason": b"SENTINEL-SIGNATURE-REASON",
    "signature-location": b"SENTINEL-SIGNATURE-LOCATION",
    "signature-contact": b"SENTINEL-SIGNATURE-CONTACT",
    "signature-token": b"SENTINEL-SIGNATURE-TOKEN",
    "signature-stream-value": b"SENTINEL-SIGNATURE-STREAM-VALUE",
    "signature-seed-value": b"SENTINEL-SIGNATURE-SEED-VALUE",
    "field-seed-value": b"SENTINEL-FIELD-SEED-VALUE",
    "field-default-value": b"SENTINEL-FIELD-DEFAULT-VALUE",
    "parent-default-value": b"SENTINEL-PARENT-DEFAULT-VALUE",
    # 关联文件（/AF、/FS）：挂在留下来的高亮批注、自由文本与表单字段上
    "associated-file-name": b"SENTINEL-ASSOCIATED-FILE.txt",
    "associated-file-bytes": ASSOCIATED_BYTES,
    # 表单字段（第 1 页）：悬浮说明 /TU、/Contents、富文本、动作、脚本、时间
    "form-tooltip": b"SENTINEL-FORM-TOOLTIP",
    "form-contents": b"SENTINEL-FORM-CONTENTS",
    "form-richtext": b"SENTINEL-FORM-RICHTEXT",
    "form-action": b"SENTINEL-FORM-ACTION",
    "form-script": b"SENTINEL-FORM-SCRIPT",
    "form-tm": b"SENTINEL-FORM-TM",
    "form-modified": b"SENTINEL-FORM-M",
    "form-created": b"SENTINEL-FORM-CREATIONDATE",
    "form-moddate": b"SENTINEL-FORM-MODDATE",
    # 不显示任何东西的键：注释名 /NM、外部数据字典 /ExData（留下来的批注与表单字段都去掉），表单字段另加富文本值
    # /RV（不是显示中的那个值）。留下来的那条高亮批注、文本字段、它的上级字段上各放一个
    "highlight-nm": b"SENTINEL-HIGHLIGHT-NM",
    "highlight-exdata": b"SENTINEL-HIGHLIGHT-EXDATA",
    "field-nm": b"SENTINEL-FIELD-NM",
    "field-exdata": b"SENTINEL-FIELD-EXDATA",
    "field-rv": b"SENTINEL-FIELD-RICHVALUE",
    "parent-nm": b"SENTINEL-PARENT-NM",
    "parent-rv": b"SENTINEL-PARENT-RICHVALUE",
    # 上级字段上的悬浮说明与脚本
    "parent-tooltip": b"SENTINEL-PARENT-TOOLTIP",
    "parent-script": b"SENTINEL-PARENT-SCRIPT",
    # 另外两页上兄弟字段的悬浮说明与脚本——那两页在上传里时也不带
    "sibling-tooltip-2": b"SENTINEL-SIBLING-TOOLTIP-2",
    "sibling-tooltip-3": b"SENTINEL-SIBLING-TOOLTIP-3",
    "sibling-script-2": b"SENTINEL-SIBLING-SCRIPT-2",
    "sibling-script-3": b"SENTINEL-SIBLING-SCRIPT-3",
    # 多媒体注释里的脚本
    "screen-script": b"SENTINEL-SCREEN-SCRIPT",
    # 表单字典上不显示任何东西的键：XFA（整份表单的 XML 定义，流对象里的）、关联文件、没列进白名单的键
    "form-xfa": b"SENTINEL-FORM-XFA-VALUE",
    "form-dictionary-af": b"SENTINEL-FORM-AF-DESCRIPTION",
    "form-dictionary-note": b"SENTINEL-FORM-DICTIONARY-NOTE",
}
for _subtype in MARKUP_SUBTYPES[:-1]:  # 自由文本的正文是页面上的文字，另算
    UPLOAD_LEAKS[f"{_subtype.lower()}-comment"] = f"SENTINEL-{_subtype.upper()}-COMMENT".encode()
    UPLOAD_LEAKS[f"{_subtype.lower()}-author"] = f"SENTINEL-{_subtype.upper()}-AUTHOR".encode()
for _subtype in DROPPED_SUBTYPES:
    UPLOAD_LEAKS[f"{_subtype.lower()}-contents"] = f"RAW-{_subtype}-CONTENTS".encode()
    UPLOAD_LEAKS[f"{_subtype.lower()}-author"] = f"RAW-{_subtype}-AUTHOR".encode()
# 识别要用、所在的页在上传里时必须留在上传里的东西（名字 → 字节），KEEP_PAGE 是它所在的文档页（1-based）：
# 表单填写值、自由文本的文字（一条有外观流、一条没有）、必填字段的填写值
UPLOAD_KEEPS = {
    "form-value": FIELD_VALUES[0].encode(),
    "freetext-text": b"FREETEXT-KEEP",
    "freetext-text-without-appearance": b"FREETEXT-NOAP-KEEP",
    "required-field-value": REQUIRED_FIELD_VALUE.encode(),
    "seal-appearance": b"SEAL-AP-KEEP",  # 签章图样：签名域外观流里画的字
}
KEEP_PAGE = {"form-value": 1, "freetext-text": 1, "freetext-text-without-appearance": 1, "required-field-value": 2, "seal-appearance": 1}
# 图层（可选内容）：目录的 OCProperties 里一个关闭的图层、一个打开的图层，页上的注释经 /OC 挂进图层。带 /OC 的注释与
# 表单字段整条不带——不论 /OC 指图层还是图层成员字典、不论图层开没开（上传件不带 OCProperties，没有判断可见性的依据）。
# 下面是 layer_pdf（另一份源 PDF）里不该外发的哨兵（名字 → 字节）与必须留下的。两张表单独放着，不并进 UPLOAD_LEAKS /
# UPLOAD_KEEPS——那两张表的「布置自证」是对 annotated_pdf 查的
LAYER_OFF_NAME = "SENTINEL-LAYER-OFF-NAME"
LAYER_ON_NAME = "SENTINEL-LAYER-ON-NAME"
LAYER_INLINE_NAME = "SENTINEL-LAYER-INLINE-NAME"
LAYER_CONFIG_NAME = "SENTINEL-LAYER-CONFIG-NAME"
LAYER_LEAKS = {
    # 关闭图层里的：带外观流的自由文本（文字画在外观流里）、没有外观流的自由文本（页面上显示的就是 /Contents）、
    # 两个文本字段的填写值、其中一个独占的上级字段的字段名
    "layer-off-freetext-text": b"SENTINEL-LAYER-OFF-FREETEXT-TEXT",
    "layer-off-freetext-noap-text": b"SENTINEL-LAYER-OFF-NOAP-TEXT",
    "layer-off-field-value": b"SENTINEL-LAYER-OFF-FIELD-VALUE",
    "layer-off-field-own-value": b"SENTINEL-LAYER-OFF-FIELD-OWN-VALUE",
    "layer-off-parent-name": b"SENTINEL-LAYER-OFF-PARENT",
    # 打开图层里的自由文本、/OC 指图层成员字典的、/OC 直接写成字典的：一并去掉。源页面上看得见的文字（这三条与下面
    # 要留下的三条）都取得短：这一页要进识别（文字层不到快速路径的门槛），端点才收得到它
    "layer-on-freetext-text": b"ONLAYER-FT",
    "layer-member-freetext-text": b"MEMBER-FT",
    "layer-inline-freetext-text": b"INLINE-FT",
    # 图层名与图层配置的名字：不是页面上显示的东西
    "layer-name-off": LAYER_OFF_NAME.encode(),
    "layer-name-on": LAYER_ON_NAME.encode(),
    "layer-name-inline": LAYER_INLINE_NAME.encode(),
    "layer-config-name": LAYER_CONFIG_NAME.encode(),
}
LAYER_KEEPS = {
    "freetext-text": b"NORMAL-FT-KEEP",  # 同页不带 /OC 的自由文本
    "freetext-null-oc-text": b"NULLOC-FT-KEEP",  # /OC 显式写成 null 的没有外观流的自由文本（等于没有 /OC）
    "field-value": b"NORMAL-FD-KEEP",  # 与图层里的一个字段同属一个上级字段的正常字段
}
# layer_pdf 页上各条的位置，自上而下（标签 → 页面上的矩形）
LAYER_RECTS = {label: pymupdf.Rect(72, top, 400, top + 22) for label, top in (
    ("off-freetext", 60), ("off-freetext-noap", 90), ("off-field", 120), ("off-field-own", 150),
    ("on-freetext", 190), ("member-freetext", 220), ("inline-freetext", 250),
    ("normal-freetext", 290), ("null-oc-freetext", 320), ("normal-field", 350),
)}
LAYER_ROWS = tuple(LAYER_RECTS)  # 源页面上全部十条，按自上而下的顺序
# 处理后第 1 页上应剩的注释（按顺序）：每种可见批注各一条、另放的那条显示中的没有外观流的自由文本，最后是三个
# 显示中的表单字段（insert_pdf 把它们追加在页上注释的末尾）。那条回复高亮与隐藏起来的注释不在此列——见 UPLOAD_LEAKS
# 里的 reply-、hidden- 各项
KEPT_SUBTYPES = list(MARKUP_SUBTYPES) + ["FreeText", "Widget", "Widget", "Widget"]
# 看不见的信息所在的键——工作说明第 4、5 条各列的那一份，这里测试自己再列一遍（不引用实现里的常量），
# 另加实测会随页带出来的关联文件 /AF、/FS，和不显示任何东西的注释名 /NM、外部数据 /ExData（表单字段另加
# 富文本值 /RV）
MARKUP_HIDDEN_KEYS = {
    "Contents", "T", "RC", "Popup", "IRT", "RT", "A", "AA", "Subj", "M", "TU", "TM",
    "CreationDate", "ModDate", "CA", "AF", "FS", "NM", "ExData",
}
FIELD_HIDDEN_KEYS = {"Contents", "RC", "A", "AA", "TU", "TM", "M", "CreationDate", "ModDate", "AF", "FS", "SV", "DV",
                     "NM", "ExData", "RV"}
# 上传件的表单字典只留显示字段要用的键（测试自己再列一遍，不引用实现里的常量）
ACROFORM_KEEP_KEYS = {"Fields", "DR", "DA", "NeedAppearances", "Q", "SigFlags"}
_INDIRECT_REF_RE = re.compile(r"(\d+)\s+\d+\s+R\b")
# 注释标志位里「不显示」的三位（测试常量：Invisible、Hidden、NoView），夹具与「布置自证」用
_ANNOT_HIDDEN = 0x2


def _javascript(sentinel: str) -> str:
    """一段带哨兵的 JavaScript 动作字典的源码（触发时机 /F：字段值变化时）。"""
    return f"<</F << /S /JavaScript /JS ({sentinel}) >> >>"


def _set_keys(doc, xref: int, pairs) -> None:
    for key, value in pairs:
        doc.xref_set_key(xref, key, value)


def _add_text_widget(page, name: str, value: str, rect: pymupdf.Rect) -> int:
    """经 PyMuPDF 接口加一个文本字段（带外观流），返回它的对象号——新加的注释排在页上注释的末尾。"""
    widget = pymupdf.Widget()
    widget.field_type = pymupdf.PDF_WIDGET_TYPE_TEXT
    widget.field_name = name
    widget.field_value = value
    widget.rect = rect
    widget.text_fontsize = 14
    page.add_widget(widget)
    xref = page.annot_xrefs()[-1][0]
    assert page.parent.xref_get_key(xref, "Subtype")[1] == "/Widget", "新加的字段应当排在页上注释的末尾"
    return xref


def _add_invisible_info(doc, made: dict, widgets: list, hidden_field: int, hidden_annots: list, required_field: int,
                        signature_own: int, signature_kid: int) -> int:
    """直接改对象：给留下来的表单字段、上级字段、高亮批注、自由文本挂上看不见的信息（含一个关联文件，
    文件内容是哨兵）；给三个字段接上同一个上级字段；给不显示的注释与字段打上标志；放两个签名域；表单字典上放齐
    该放的键。"""
    leaf1, leaf2, leaf3 = widgets
    highlight, free_text = made["Highlight"], made["FreeText"]
    _set_keys(doc, leaf1, (
        ("Contents", "(SENTINEL-FORM-CONTENTS)"), ("RC", "(SENTINEL-FORM-RICHTEXT)"),
        ("A", "<</S /JavaScript /JS (SENTINEL-FORM-ACTION) >>"), ("AA", _javascript("SENTINEL-FORM-SCRIPT")),
        ("TM", "(SENTINEL-FORM-TM)"), ("M", "(SENTINEL-FORM-M)"), ("CreationDate", "(SENTINEL-FORM-CREATIONDATE)"),
        ("ModDate", "(SENTINEL-FORM-MODDATE)"), ("SV", "<</V (SENTINEL-FIELD-SEED-VALUE) /Reason (SENTINEL-FIELD-SEED-REASON)>>"),
        ("DV", "(SENTINEL-FIELD-DEFAULT-VALUE)"),
        # 注释名（PyMuPDF 加字段时本来就写了一个，这里换成哨兵）、外部数据字典、富文本值
        ("NM", "(SENTINEL-FIELD-NM)"), ("ExData", "<</Type /ExData /NOTE (SENTINEL-FIELD-EXDATA)>>"),
        ("RV", "<</V (SENTINEL-FIELD-RICHVALUE)>>"),
    ))
    doc.xref_set_key(leaf2, "AA", _javascript("SENTINEL-SIBLING-SCRIPT-2"))
    doc.xref_set_key(leaf3, "AA", "<</C << /S /JavaScript /JS (SENTINEL-SIBLING-SCRIPT-3) >> >>")  # 计算脚本：会进 AcroForm/CO
    parent = doc.get_new_xref()
    kids = " ".join(f"{xref} 0 R" for xref in widgets)
    doc.update_object(parent, f"<< /T (group) /TU (SENTINEL-PARENT-TOOLTIP) /Kids [{kids}] >>")
    doc.xref_set_key(parent, "AA", _javascript("SENTINEL-PARENT-SCRIPT"))
    doc.xref_set_key(parent, "DV", "(SENTINEL-PARENT-DEFAULT-VALUE)")
    doc.xref_set_key(parent, "NM", "(SENTINEL-PARENT-NM)")
    doc.xref_set_key(parent, "RV", "<</V (SENTINEL-PARENT-RICHVALUE)>>")
    for xref in widgets:
        doc.xref_set_key(xref, "Parent", f"{parent} 0 R")
    # 签名域两个。签名字典里是签署人、签署时间、原因、地点、联系方式与签名令牌；上级字段 sig_group 自己也挂一个签名值
    signature = doc.get_new_xref()
    doc.update_object(signature, "<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached "
                                   "/Name (SENTINEL-SIGNATURE-SIGNER) /M (SENTINEL-SIGNATURE-TIME) "
                                   "/Reason (SENTINEL-SIGNATURE-REASON) /Location (SENTINEL-SIGNATURE-LOCATION) "
                                   "/ContactInfo (SENTINEL-SIGNATURE-CONTACT) /ByteRange [0 100 200 50] "
                                   "/Contents (SENTINEL-SIGNATURE-TOKEN) >>")
    doc.xref_set_key(signature_own, "FT", "/Sig")
    doc.xref_set_key(signature_own, "V", f"{signature} 0 R")
    doc.xref_set_key(signature_own, "SV", "<</V (SENTINEL-SIGNATURE-SEED-VALUE)>>")
    signature_stream = doc.get_new_xref()
    doc.update_object(signature_stream, "<<>>")
    doc.update_stream(signature_stream, b"SENTINEL-SIGNATURE-STREAM-VALUE")
    signature_group = doc.get_new_xref()
    doc.update_object(signature_group, f"<< /FT /Sig /T (sig_group) /V {signature} 0 R /Kids [{signature_kid} 0 R] >>")
    doc.xref_set_key(signature_kid, "Parent", f"{signature_group} 0 R")
    doc.xref_set_key(signature_kid, "FT", "null")  # 类型从上级字段继承
    doc.xref_set_key(signature_kid, "V", f"{signature_stream} 0 R")
    # 不显示的：注释标志 /F——Hidden 的表单字段（挂在另一个上级字段下，它的上级字段随它一起不该出现在上传件里）、
    # Invisible / Hidden / NoView 的自由文本。必填字段的字段标志 /Ff 值 2 照规范设上
    hidden_parent = doc.get_new_xref()
    doc.update_object(hidden_parent, f"<< /T (hidden_group) /Kids [{hidden_field} 0 R] >>")
    doc.xref_set_key(hidden_field, "Parent", f"{hidden_parent} 0 R")
    doc.xref_set_key(hidden_field, "F", str(_ANNOT_HIDDEN))
    for xref, flags in zip(hidden_annots, (flags for flags, _ in HIDDEN_FREETEXTS)):
        doc.xref_set_key(xref, "F", str(flags))
    doc.xref_set_key(required_field, "Ff", "2")
    # 表单字典写成间接对象（PyMuPDF 自己建表单时是写在目录里的）。PyMuPDF 1.28.2 的 insert_pdf 只在前一种写法下
    # 会把源文档表单字典里的 Fields 清空——同一份源文档第二次重建起表单字段就没了，见 UploadSubPdfTest「源文档」一组
    acroform = doc.get_new_xref()
    doc.update_object(acroform, f"<< /Fields [{parent} 0 R {hidden_parent} 0 R {signature_group} 0 R] >>")
    doc.xref_set_key(doc.pdf_catalog(), "AcroForm", f"{acroform} 0 R")
    file_stream = doc.get_new_xref()
    doc.update_object(file_stream, "<<>>")
    doc.update_stream(file_stream, ASSOCIATED_BYTES)
    file_spec = doc.get_new_xref()
    doc.update_object(file_spec, "<< /Type /Filespec /F (SENTINEL-ASSOCIATED-FILE.txt) "
                                 f"/UF (SENTINEL-ASSOCIATED-FILE.txt) /EF << /F {file_stream} 0 R >> >>")
    _set_keys(doc, highlight, (
        ("Subj", "(SENTINEL-HIGHLIGHT-SUBJECT)"), ("RC", "(SENTINEL-HIGHLIGHT-RICHTEXT)"),
        ("CA", "(SENTINEL-HIGHLIGHT-POPUP-CAPTION)"), ("M", "(SENTINEL-HIGHLIGHT-M)"),
        ("CreationDate", "(SENTINEL-HIGHLIGHT-CREATIONDATE)"), ("ModDate", "(SENTINEL-HIGHLIGHT-MODDATE)"),
        ("TM", "(SENTINEL-HIGHLIGHT-TM)"), ("TU", "(SENTINEL-HIGHLIGHT-TU)"),
        ("A", "<</S /JavaScript /JS (SENTINEL-HIGHLIGHT-ACTION) >>"), ("AA", _javascript("SENTINEL-HIGHLIGHT-SCRIPT")),
        ("AF", f"[{file_spec} 0 R]"),
        # 注释名（PyMuPDF 建批注时本来就写了一个，这里换成哨兵）、外部数据字典
        ("NM", "(SENTINEL-HIGHLIGHT-NM)"), ("ExData", "<</Type /ExData /NOTE (SENTINEL-HIGHLIGHT-EXDATA)>>"),
    ))
    doc.xref_set_key(leaf1, "AF", f"[{file_spec} 0 R]")
    # 表单字典上的键：不显示任何东西的（XFA、关联文件、一个没列进白名单的自定义键）与显示字段要用的（/DR、/DA、
    # /NeedAppearances、/Q、/SigFlags，它们要留下）各放齐
    xfa = doc.get_new_xref()
    doc.update_object(xfa, "<<>>")
    doc.update_stream(xfa, XFA_BYTES)
    form_file_spec = doc.get_new_xref()
    doc.update_object(form_file_spec, "<< /Type /Filespec /F (SENTINEL-FORM-AF.txt) /UF (SENTINEL-FORM-AF.txt) "
                                       f"/Desc (SENTINEL-FORM-AF-DESCRIPTION) /EF << /F {file_stream} 0 R >> >>")
    _set_keys(doc, acroform, (
        ("XFA", f"{xfa} 0 R"), ("AF", f"[{form_file_spec} 0 R]"), ("ZSNote", "(SENTINEL-FORM-DICTIONARY-NOTE)"),
        ("DR", "<< /Font << /Helv << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >>"), ("DA", "(0 g 0 T /Helv 12 Tf)"),
        ("NeedAppearances", "false"), ("Q", "1"), ("SigFlags", "3"),
    ))
    # 回复关系：/IRT 指向被回复的注释。带它的注释在重建时会被 PyMuPDF 丢掉（insert_pdf 的既有行为），所以不放在
    # 上面那条要留下来的高亮上，另起一条
    _set_keys(doc, made["Reply"], (("IRT", f"{made['Text']} 0 R"), ("RT", "/IR")))
    _set_keys(doc, free_text, (
        ("T", "(SENTINEL-FREETEXT-AUTHOR)"), ("TU", "(SENTINEL-FREETEXT-TOOLTIP)"),
        ("Subj", "(SENTINEL-FREETEXT-SUBJECT)"), ("M", "(SENTINEL-FREETEXT-M)"), ("FS", f"{file_spec} 0 R"),
    ))


def _add_raw_annotations(doc, page_xref: int, annots: str, highlight: int) -> None:
    """直接写对象往第 1 页上添注释：每种不带的类型各一条、一条 Acrobat 写法的便签、两条没有外观流的自由文本。"""
    icon = doc.get_new_xref()  # 一个极简的外观流：没有外观流的注释会让 MuPDF 在加载页面时报错，测试输出就不再干净
    doc.update_object(icon, "<< /Type /XObject /Subtype /Form /BBox [0 0 20 20] /Resources << >> /Length 18 >>")
    doc.update_stream(icon, b"0 0 1 RG 1 1 18 18 S")
    extra = []
    for subtype in DROPPED_SUBTYPES:
        xref = doc.get_new_xref()
        popup_parent = f"/Parent {highlight} 0 R " if subtype == "Popup" else ""
        contents = f"/Contents (RAW-{subtype}-CONTENTS) /T (RAW-{subtype}-AUTHOR)"
        doc.update_object(xref, f"<< /Type /Annot /Subtype /{subtype} /Rect [480 380 520 410] {popup_parent}"
                                 f"/AP << /N {icon} 0 R >> {contents} >>")
        if subtype == "Screen":
            doc.xref_set_key(xref, "A", "<</S /JavaScript /JS (SENTINEL-SCREEN-SCRIPT) >>")
        if subtype == "Popup":
            doc.xref_set_key(highlight, "Popup", f"{xref} 0 R")
        extra.append(xref)
    # Acrobat 写法的便签：正文与批注人直接在便签上（高亮批注的 /IRT 指向它）
    extra.append(doc.get_new_xref())
    doc.update_object(extra[-1], "<< /Type /Annot /Subtype /Text /Rect [540 80 560 100] /F 4 /AP << /N "
                                 f"{icon} 0 R >> /Contents (SENTINEL-NOTE-TEXT) /T (SENTINEL-NOTE-AUTHOR) >>")
    # 两条没有外观流的自由文本：页面上显示的就是 /Contents 这段文字（阅读器现画）。一条显示，一条带隐藏标志（整条不带）
    appearance = "/DA (/Helv 12 Tf 0 g)"
    for flags, rest in (
        (4, "/Contents (FREETEXT-NOAP-KEEP) /T (SENTINEL-FREETEXT-NOAP-AUTHOR) /TU (SENTINEL-FREETEXT-NOAP-TOOLTIP)"),
        (2, "/Contents (SENTINEL-HIDDEN-FREETEXT-TEXT)"),
    ):
        extra.append(doc.get_new_xref())
        doc.update_object(extra[-1], "<< /Type /Annot /Subtype /FreeText /Rect [72 347 400 372] "
                                     f"/F {flags} {appearance} {rest} >>")
    doc.xref_set_key(page_xref, "Annots", annots.rstrip("]") + " " + " ".join(f"{xref} 0 R" for xref in extra) + "]")


def annotated_pdf(text_layer_pages=()) -> bytes:
    """三页「什么都带」的源 PDF。第 1 页：一个带悬浮说明与脚本的表单字段、每种可见批注各一条（另带批注文字、批注人等）、
    两条便签、两个链接、一个页面附件、每种不带的类型各一条、一条隐藏的没有外观流的自由文本、三条隐藏的有外观流的
    自由文本、一个隐藏的表单字段、两个签名域（其中一个的类型写在上级字段上）、右下角一张带哨兵的 JPEG 图片（图片流里
    的附属信息也不该外发）；第 2、3 页各有一个与它同组的兄弟字段，第 2 页另有一个必填（字段标志值 2）、正常显示的字段；
    表单字典是间接对象，上面放齐了该带的与不该带的键。
    text_layer_pages（1-based）里的页写成长文字层（走快速路径，不进识别），其余页只有一行短标记。
    文档另带元数据与一个内嵌文件。"""
    doc = pymupdf.open()
    doc.set_metadata({"author": "SENTINEL-DOC-AUTHOR", "title": "SENTINEL-DOC-TITLE",
                      "keywords": "SENTINEL-DOC-KEYWORDS"})
    doc.embfile_add("SENTINEL-DOC-EMBEDDED.xlsx", b"SENTINEL-DOC-EMBEDDED-BYTES")
    for number in (1, 2, 3):
        page = doc.new_page()
        if number in text_layer_pages:
            for line, y in enumerate((80, 100, 120)):  # 分 3 行注入——单行超页宽会截断
                page.insert_text((72, y), f"LAYER-{number}-{line}-" + "x" * 40)
        else:
            page.insert_text((72, 96), f"MARK-{number - 1}")

    # PyMuPDF 接口能添加的先添完：之后要直接改对象，改过之后已取出的 Page 对象失效
    widgets = []
    for number, page in enumerate(doc, start=1):
        widget = pymupdf.Widget()
        widget.field_type = pymupdf.PDF_WIDGET_TYPE_TEXT
        widget.field_name = f"leaf{number}"
        widget.field_value = FIELD_VALUES[number - 1]
        widget.field_label = "SENTINEL-FORM-TOOLTIP" if number == 1 else f"SENTINEL-SIBLING-TOOLTIP-{number}"  # 落在 /TU
        widget.rect = FIELD_RECT
        widget.text_fontsize = 14
        page.add_widget(widget)
        widgets.append([entry[0] for entry in page.annot_xrefs()
                        if doc.xref_get_key(entry[0], "Subtype")[1] == "/Widget"][0])
    # 两块空白位置（页面上没有别的注释）：不显示的字段放在这里，「它确实没画出来」才验得干净
    hidden_field = _add_text_widget(doc[0], "hidden_by_flag", HIDDEN_FIELD_VALUE, HIDDEN_FIELD_RECT)
    required_field = _add_text_widget(doc[1], "required_field", REQUIRED_FIELD_VALUE, REQUIRED_FIELD_RECT)
    signature_own = _add_text_widget(doc[0], "sig_own", "SEAL-AP-KEEP", SIGNATURE_RECTS[0])
    signature_kid = _add_text_widget(doc[0], "sig_inherited", "SEAL-AP-KEEP", SIGNATURE_RECTS[1])
    first = doc[0]
    made = {}
    for method, subtype, args in PAGE_MARKS:
        annot = getattr(first, f"add_{method}")(*args)
        annot.set_info(content=f"SENTINEL-{subtype.upper()}-COMMENT", title=f"SENTINEL-{subtype.upper()}-AUTHOR")
        annot.update()
        made[subtype] = annot.xref
    reply = first.add_highlight_annot(pymupdf.Rect(72, 102, 240, 112))  # 对便签的一条回复
    reply.set_info(content="SENTINEL-REPLY-COMMENT", title="SENTINEL-REPLY-AUTHOR")
    reply.update()
    made["Reply"] = reply.xref
    free_text = first.add_freetext_annot(pymupdf.Rect(72, 440, 400, 465), "FREETEXT-KEEP", fontsize=12)
    free_text.update()
    made["FreeText"] = free_text.xref
    hidden_annots = []
    for _, text in HIDDEN_FREETEXTS:  # PyMuPDF 建自由文本时就生成外观流，文字在外观流里；隐藏标志在直接改对象那一步打
        annot = first.add_freetext_annot(pymupdf.Rect(400, 440, 580, 465), text, fontsize=12)
        annot.update()
        hidden_annots.append(annot.xref)
    note = first.add_text_annot(pymupdf.Point(500, 90), "SENTINEL-NOTE-POPUP-TEXT")  # PyMuPDF 把正文放进配套的 Popup
    note.set_info(title="SENTINEL-NOTE-POPUP-AUTHOR")
    note.update()
    made["Text"] = note.xref
    first.insert_link({"kind": pymupdf.LINK_URI, "from": pymupdf.Rect(72, 50, 200, 62),
                       "uri": "https://SENTINEL-LINK-URI.example.invalid/secret"})
    first.insert_link({"kind": pymupdf.LINK_GOTO, "from": pymupdf.Rect(72, 64, 200, 76), "page": 1})
    first.add_file_annot(pymupdf.Point(300, 520), ATTACHMENT_BYTES, filename="SENTINEL-PAGE-ATTACHMENT.bin",
                         ufilename="SENTINEL-PAGE-ATTACHMENT.bin", desc="SENTINEL-PAGE-ATTACHMENT-DESCRIPTION")
    with quiet_mupdf():  # 夹具的 ICC 段是假的，从字节加载这张图时 MuPDF 往标准输出报一行错、照常解码
        first.insert_image(PAGE_IMAGE_RECT, stream=tagged_jpeg())
    page_xref = first.xref
    annots = doc.xref_get_key(page_xref, "Annots")[1]

    _add_invisible_info(doc, made, widgets, hidden_field, hidden_annots, required_field, signature_own, signature_kid)
    _add_raw_annotations(doc, page_xref, annots, made["Highlight"])
    data = doc.tobytes()
    doc.close()
    return data


def layer_pdf() -> bytes:
    """一页带图层的源 PDF。目录的 OCProperties 记着两个图层，一个关闭、一个打开。页面上自上而下：关闭图层里一个带外观流
    的自由文本、一个没有外观流的自由文本、两个文本字段（一个与下面的正常字段同属上级字段 layer_group，另一个独占一个
    上级字段）；打开图层里一个自由文本；/OC 指图层成员字典的、/OC 直接写成字典的自由文本各一个；最后是不带 /OC 的
    自由文本、/OC 显式写成 null 的没有外观流的自由文本、正常的文本字段。"""
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 40), "MARK-L")  # 短标记：这一页的文字层不到快速路径的门槛，进识别（线上级用例要端点收得到它）
    layer_off = doc.get_new_xref()
    doc.update_object(layer_off, f"<< /Type /OCG /Name ({LAYER_OFF_NAME}) /Intent (/View) >>")
    layer_on = doc.get_new_xref()
    doc.update_object(layer_on, f"<< /Type /OCG /Name ({LAYER_ON_NAME}) >>")
    membership = doc.get_new_xref()
    doc.update_object(membership, f"<< /Type /OCMD /OCGs [{layer_off} 0 R] /P /AllOff >>")
    doc.xref_set_key(doc.pdf_catalog(), "OCProperties",
                     f"<< /OCGs [{layer_off} 0 R {layer_on} 0 R] /D << /Name ({LAYER_CONFIG_NAME}) /OFF [{layer_off} 0 R] "
                     f"/ON [{layer_on} 0 R] >> >>")
    # PyMuPDF 接口能添加的先添完：之后要直接改对象，改过之后已取出的 Page 对象失效
    height = page.rect.height
    made = {}
    for label, leak in (("off-freetext", "layer-off-freetext-text"), ("on-freetext", "layer-on-freetext-text"),
                        ("member-freetext", "layer-member-freetext-text"), ("inline-freetext", "layer-inline-freetext-text"),
                        ("normal-freetext", None)):
        text = LAYER_KEEPS["freetext-text"] if leak is None else LAYER_LEAKS[leak]
        annot = page.add_freetext_annot(LAYER_RECTS[label], text.decode(), fontsize=11)
        annot.update()  # PyMuPDF 建自由文本时就生成外观流，文字在外观流里
        made[label] = annot.xref
    off_field = _add_text_widget(page, "layer_hidden", LAYER_LEAKS["layer-off-field-value"].decode(), LAYER_RECTS["off-field"])
    own_field = _add_text_widget(page, "layer_hidden_own", LAYER_LEAKS["layer-off-field-own-value"].decode(),
                                 LAYER_RECTS["off-field-own"])
    normal_field = _add_text_widget(page, "layer_normal", LAYER_KEEPS["field-value"].decode(), LAYER_RECTS["normal-field"])
    page_xref = page.xref
    annots = doc.xref_get_key(page_xref, "Annots")[1]
    # /OC：指关闭的图层、打开的图层、图层成员字典（/OCMD），或直接写成字典
    for label, value in (("off-freetext", f"{layer_off} 0 R"), ("on-freetext", f"{layer_on} 0 R"),
                         ("member-freetext", f"{membership} 0 R"),
                         ("inline-freetext", f"<< /Type /OCG /Name ({LAYER_INLINE_NAME}) >>")):
        doc.xref_set_key(made[label], "OC", value)
    for xref in (off_field, own_field):
        doc.xref_set_key(xref, "OC", f"{layer_off} 0 R")
    # 字段树：layer_group 下一个是图层里的、一个正常；另一个图层里的字段独占一个上级字段
    group = doc.get_new_xref()
    doc.update_object(group, f"<< /T (layer_group) /Kids [{off_field} 0 R {normal_field} 0 R] >>")
    own_parent = doc.get_new_xref()
    doc.update_object(own_parent, f"<< /T ({LAYER_LEAKS['layer-off-parent-name'].decode()}) /Kids [{own_field} 0 R] >>")
    for xref, parent in ((off_field, group), (normal_field, group), (own_field, own_parent)):
        doc.xref_set_key(xref, "Parent", f"{parent} 0 R")
    doc.xref_set_key(doc.pdf_catalog(), "AcroForm/Fields", f"[{group} 0 R {own_parent} 0 R]")
    # 两条没有外观流的自由文本：页面上显示的就是 /Contents 这段文字。一条 /OC 显式写成 null（等于没有 /OC），一条在关闭图层里
    extra = []
    for label, oc, text in (("null-oc-freetext", "null", LAYER_KEEPS["freetext-null-oc-text"]),
                            ("off-freetext-noap", f"{layer_off} 0 R", LAYER_LEAKS["layer-off-freetext-noap-text"])):
        extra.append(doc.get_new_xref())
        x0, y0, x1, y1 = LAYER_RECTS[label]
        doc.update_object(extra[-1], f"<< /Type /Annot /Subtype /FreeText /Rect [{x0:g} {height - y1:g} {x1:g} {height - y0:g}] "
                                     f"/F 4 /DA (/Helv 11 Tf 0 g) /OC {oc} /Contents ({text.decode()}) >>")
    doc.xref_set_key(page_xref, "Annots", annots.rstrip("]") + " " + " ".join(f"{xref} 0 R" for xref in extra) + "]")
    data = doc.tobytes()
    doc.close()
    return data


# 签名域的 /FT 写成间接引用时所指对象的几种情形（signature_type_pdf）；签名值里的哨兵
UNREADABLE_TYPE_LEAKS = {
    "unreadable-type-signer": b"SENTINEL-UNREADABLE-TYPE-SIGNER",
    "unreadable-type-token": b"SENTINEL-UNREADABLE-TYPE-TOKEN",
}


@contextlib.contextmanager
def quiet_mupdf():
    """读残缺文件时 MuPDF 会往标准输出打错误行、往它的告警攒存里记几笔。这里把它打出来的关掉、攒存清空，退出时再清
    ——别的用例断言过「没有 MuPDF 告警」。退出时清两遍：攒存清空之后，MuPDF 还会把这一轮攒下的「… repeated N times…」
    汇总行补出来，先读走它再清一次。"""
    shown = pymupdf.TOOLS.mupdf_display_errors()
    pymupdf.TOOLS.mupdf_display_errors(False)
    pymupdf.TOOLS.reset_mupdf_warnings()
    try:
        yield
    finally:
        pymupdf.TOOLS.reset_mupdf_warnings()
        pymupdf.TOOLS.mupdf_warnings()
        pymupdf.TOOLS.reset_mupdf_warnings()
        pymupdf.TOOLS.mupdf_display_errors(shown)


def signature_type_pdf(own_type: bool, state: str, signature_value: bool = True) -> bytes:
    """一个字段的 /FT 写成间接引用的一页 PDF，另有一个正常的文本字段。own_type：/FT 写在字段自己身上（True），或写在它的
    上级字段上、自己没有 /FT（False）。state 是所指对象的情形："readable"——一个写着 /Sig 的对象；"unloadable"——对象号
    在 xref 表里登记着，文件里那一段却被抹成了注释，读不出来；"undefined"——对象号登记了却从未定义。signature_value
    （缺省 True）：它的填写值是一个带着哨兵的签名字典；False：留着加字段时那个普通的字符串填写值。"""
    doc = pymupdf.open()
    page = doc.new_page()
    signature = _add_text_widget(page, "sig", "SEAL-AP-KEEP", pymupdf.Rect(72, 100, 300, 140))
    text = _add_text_widget(page, "text", "TEXT-VALUE-KEEP", pymupdf.Rect(72, 200, 300, 240))
    if signature_value:
        value = doc.get_new_xref()
        doc.update_object(value, "<< /Type /Sig /Name (SENTINEL-UNREADABLE-TYPE-SIGNER) /ByteRange [0 100 200 50] "
                                   "/Contents (SENTINEL-UNREADABLE-TYPE-TOKEN) >>")
        doc.xref_set_key(signature, "V", f"{value} 0 R")
    type_object = doc.get_new_xref()
    doc.update_object(type_object, "/Sig")
    if own_type:
        holder = signature
    else:
        holder = doc.get_new_xref()
        doc.update_object(holder, f"<< /T (group) /Kids [{signature} 0 R] >>")
        doc.xref_set_key(signature, "Parent", f"{holder} 0 R")
        doc.xref_set_key(signature, "FT", "null")  # 类型从上级字段继承
        doc.xref_set_key(doc.pdf_catalog(), "AcroForm/Fields", f"[{holder} 0 R {text} 0 R]")
    if state == "undefined":
        type_object = doc.get_new_xref()  # 登记一个对象号，不定义它
    doc.xref_set_key(holder, "FT", f"{type_object} 0 R")
    data = doc.tobytes()
    doc.close()
    if state == "unloadable":
        # 把那个对象在文件里的那一段换成等长的注释：xref 表登记的位置上读不出对象来
        source = data.decode("latin-1")
        body = re.search(r"(?m)^%d 0 obj\n/Sig\nendobj" % type_object, source)
        assert body, "夹具：找不到类型对象在文件里的那一段"
        data = source.replace(body.group(0), "%" * len(body.group(0)), 1).encode("latin-1")
    return data


def untyped_signature_pdf(case: str) -> bytes:
    """类型读不出一个名字来的字段带着签名值的一页 PDF（signature_type_pdf 之外的那几种写法）。case："absent"——没有 /FT；
    "null-object"——/FT 所指是个空对象；"not-a-name"——/FT 所指是个字符串；"stream"——没有 /FT、/V 是一个签名流；
    "inherited"——没有 /FT 的上级字段带着签名字典，子字段是 /Sig、自己没有 /V（/V 可以沿 /Parent 继承）。"""
    doc = pymupdf.open()
    signature = _add_text_widget(doc.new_page(), "sig", "SEAL-AP-KEEP", pymupdf.Rect(72, 100, 300, 140))
    value = doc.get_new_xref()
    doc.update_object(value, "<< /Type /Sig /Name (SENTINEL-UNREADABLE-TYPE-SIGNER) /ByteRange [0 100 200 50] "
                               "/Contents (SENTINEL-UNREADABLE-TYPE-TOKEN) >>")
    if case == "stream":
        doc.update_object(value, "<<>>")
        doc.update_stream(value, UNREADABLE_TYPE_LEAKS["unreadable-type-token"])
    if case == "inherited":
        group = doc.get_new_xref()
        doc.update_object(group, f"<< /T (group) /V {value} 0 R /Kids [{signature} 0 R] >>")
        doc.xref_set_key(signature, "Parent", f"{group} 0 R")
        doc.xref_set_key(signature, "FT", "/Sig")
        doc.xref_set_key(signature, "V", "null")
        doc.xref_set_key(doc.pdf_catalog(), "AcroForm/Fields", f"[{group} 0 R]")
    else:
        doc.xref_set_key(signature, "V", f"{value} 0 R")
        if case == "null-object":
            doc.xref_set_key(signature, "FT", f"{doc.get_new_xref()} 0 R")
            doc.update_object(int(doc.xref_get_key(signature, "FT")[1].split()[0]), "null")
        elif case == "not-a-name":
            doc.xref_set_key(signature, "FT", f"{doc.get_new_xref()} 0 R")
            doc.update_object(int(doc.xref_get_key(signature, "FT")[1].split()[0]), "(Sig)")
        else:
            doc.xref_set_key(signature, "FT", "null")  # absent、stream：没有 /FT
    data = doc.tobytes()
    doc.close()
    return data


def plain_rebuild(source: bytes, *ranges) -> bytes:
    """处理之前的重建方式（insert_pdf 缺省参数 + 不回收的保存）——保真对照的基准。"""
    doc = pymupdf.open(stream=source, filetype="pdf")
    sub = pymupdf.open()
    try:
        for first, last in ranges:
            sub.insert_pdf(doc, from_page=first, to_page=last)
        return sub.tobytes()
    finally:
        sub.close()
        doc.close()


def indirect_refs(source: str) -> list:
    """PDF 源码串里全部间接引用的对象号（"12 0 R" → 12）。"""
    return [int(match.group(1)) for match in _INDIRECT_REF_RE.finditer(source)]


def key_source(doc, xref: int, key: str):
    """对象某个键的值的源码：间接引用给所指对象的源码；键不存在（null）返回 None。"""
    kind, value = doc.xref_get_key(xref, key)
    if kind == "xref":
        return doc.xref_object(int(value.split()[0]), compressed=True)
    return None if kind == "null" else value


def live_keys(doc, xref: int) -> dict:
    """对象上未置 null 的键：{键: 值的源码}（置 null 即删除）。"""
    keys = {}
    for key in doc.xref_get_keys(xref):
        kind, value = doc.xref_get_key(xref, key)
        if kind != "null":
            keys[key] = value
    return keys


def upload_annotations(pdf_bytes: bytes) -> list:
    """页面上挂着的注释：[(页下标, Subtype 名, {未置 null 的键: 值}, xref)]，按页序、页内按 /Annots 的顺序。
    只读对象，不加载页面。"""
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        entries = []
        for index in range(doc.page_count):
            for xref in indirect_refs(key_source(doc, doc.page_xref(index), "Annots") or ""):
                keys = live_keys(doc, xref)
                subtype = keys.get("Subtype", "")
                entries.append((index, subtype[1:] if subtype.startswith("/") else subtype, keys, xref))
        return entries
    finally:
        doc.close()


def layer_rows(pdf_bytes: bytes) -> list:
    """layer_pdf 的页上留着的注释是哪几条（LAYER_RECTS 的标签，按页上的顺序）——按 /Rect 对回位置。"""
    with pymupdf.open(stream=pdf_bytes, filetype="pdf") as doc:
        tops = {round(rect.y0, 2): label for label, rect in LAYER_RECTS.items()}
        return [tops[round(annotation_rect(keys, doc[index]).y0, 2)] for index, _, keys, _ in upload_annotations(pdf_bytes)]


def form_tree(pdf_bytes: bytes) -> dict:
    """表单字段树上的全部节点：{xref: {未置 null 的键: 值}}——/AcroForm 字典本身（键记作 "acroform"）、/Fields 起沿 /Kids
    走得到的节点、页面上保留的表单字段沿 /Parent 往上的上级字段。没有表单时为空。"""
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        kind, value = doc.xref_get_key(doc.pdf_catalog(), "AcroForm")
        if kind != "xref":
            return {}
        acroform = int(value.split()[0])
        widget_parents = " ".join(keys["Parent"] for _, subtype, keys, _ in upload_annotations(pdf_bytes)
                                  if subtype == "Widget" and "Parent" in keys)
        pending = [acroform] + indirect_refs(key_source(doc, acroform, "Fields") or "") + indirect_refs(widget_parents)
        nodes = {}
        while pending:
            xref = pending.pop()
            if xref in nodes:
                continue
            nodes[xref] = live_keys(doc, xref)
            pending += indirect_refs(key_source(doc, xref, "Kids") or "")
            kind, value = doc.xref_get_key(xref, "Parent")
            if kind == "xref":
                pending.append(int(value.split()[0]))
        nodes["acroform"] = nodes.pop(acroform)
        return nodes
    finally:
        doc.close()


EMPTY_SIGNATURE_KEYS = {"Type", "Sig"}  # 签名值被换成的那个空签名字典里有的键（只有这两个）


def is_empty_signature(value: str) -> bool:
    """一个值是不是「空的签名字典」：字典里只提到 /Type 与 /Sig 两个名字。"""
    return value.startswith("<<") and set(re.findall(r"/([A-Za-z0-9]+)", value)) == EMPTY_SIGNATURE_KEYS


def form_values(pdf_bytes: bytes) -> list:
    """表单字段树上全部字段的填写值 /V——含没挂在任何页上的兄弟字段；签名域被换成的空签名字典不算填写值。"""
    return sorted(keys["V"] for xref, keys in form_tree(pdf_bytes).items()
                  if xref != "acroform" and "V" in keys and not is_empty_signature(keys["V"]))


def annotation_rect(keys: dict, page) -> pymupdf.Rect:
    """注释的 /Rect（PDF 坐标，原点在左下）换算成页面坐标（原点在左上）。"""
    x0, y0, x1, y1 = (float(value) for value in keys["Rect"].strip("[]").split())
    return pymupdf.Rect(x0, page.rect.height - y1, x1, page.rect.height - y0)


def shown_widgets(page):
    """页面上显示的表单字段（注释标志不带 Invisible、Hidden、NoView 的），按页上的顺序。"""
    for widget in page.widgets():
        kind, value = page.parent.xref_get_key(widget.xref, "F")
        if kind == "int" and int(value) & (0x1 | 0x2 | 0x20):
            continue
        yield widget


def field_pairs(widgets) -> list:
    """[(字段名, 填写值)]。签名域的填写值一律记 None——它的签名值 /V 不是页面上显示的东西，签章图样在外观流里。"""
    return [(widget.field_name, None if widget.field_type == pymupdf.PDF_WIDGET_TYPE_SIGNATURE else widget.field_value)
            for widget in widgets]


def widgets_by_page(pdf_bytes: bytes) -> dict:
    """{文档页号（1-based）: [(字段名, 填写值)]}，只算显示的字段；签名域的填写值记 None（见 field_pairs）。"""
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        return {number: field_pairs(shown_widgets(page)) for number, page in enumerate(doc, start=1)}
    finally:
        doc.close()


def drawn_somewhere_in(pdf_bytes: bytes, page_index: int, rect: pymupdf.Rect) -> bool:
    """这一页的这块位置上有没有画注释：带着注释渲染与不带注释渲染的像素不同即为有。"""
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        page = doc[page_index]
        with_annots = page.get_pixmap(dpi=72, clip=rect)
        without = page.get_pixmap(dpi=72, clip=rect, annots=False)
        return with_annots.samples != without.samples
    finally:
        doc.close()


def field_appearances(pdf_bytes: bytes) -> list:
    """各页表单字段外观流的内容：[(字段名, 外观流解压后的字节)]，按页序。只读对象，不加载页面。"""
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        out = []
        for index in range(doc.page_count):
            annots = key_source(doc, doc.page_xref(index), "Annots") or ""
            for xref in indirect_refs(annots):
                keys = live_keys(doc, xref)
                if keys.get("Subtype") != "/Widget":
                    continue
                kind, value = doc.xref_get_key(xref, "AP/N")
                stream = int(value.split()[0]) if kind == "xref" else 0
                out.append((keys.get("T"), doc.xref_stream(stream) if stream else None))
        return out
    finally:
        doc.close()


def object_sources(doc) -> dict:
    """文档现有的全部对象：{对象号: 对象源码}。比对「文档有没有被改动」用。"""
    return {xref: doc.xref_object(xref) for xref in range(1, doc.xref_length())}


def object_hits(pdf_bytes: bytes, needles: dict) -> list:
    """解压后逐对象查哨兵：对象字典的源码 + 流的解压内容，返回命中的名字。
    原始字节里查不到不等于没有——流可能是压缩的。"""
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        chunks = []
        for xref in range(1, doc.xref_length()):
            source = doc.xref_object(xref, compressed=False)
            if source == "null":
                continue
            chunks.append(source)
            if doc.xref_is_stream(xref):
                chunks.append(doc.xref_stream(xref).decode("latin-1"))
        blob = "\n".join(chunks).encode("latin-1")
    finally:
        doc.close()
    return [name for name, needle in needles.items() if needle in blob]


def assert_source_carries_every_sentinel(case: unittest.TestCase, source: bytes) -> None:
    """布置自证：每个哨兵都确实在源 PDF 里——否则「上传里没有」什么也证明不了。先按原始字节找，找不到的
    （存在压缩流里的）打开读流再找。"""
    needles = {**{f"不该外发的 {name}": needle for name, needle in UPLOAD_LEAKS.items()},
               **{f"要保留的 {name}": needle for name, needle in UPLOAD_KEEPS.items()}}
    in_raw = {label for label, needle in needles.items() if needle in source}
    in_streams = object_hits(source, {label: needle for label, needle in needles.items() if label not in in_raw})
    case.assertEqual(sorted(set(needles) - in_raw - set(in_streams)), [], "源 PDF 里找不到的哨兵（布置没生效）")


# ── 测试 JPEG 构造与解码 ─────────────────────────────────────────────────────────

def jpeg_segment(code: int, body: bytes = b"") -> bytes:
    """带长度的 JPEG 段：FF、标记码、两字节段长（含它自己）、载荷。"""
    return bytes((0xFF, code)) + (len(body) + 2).to_bytes(2, "big") + body


JPEG_SOI, JPEG_EOI = b"\xff\xd8", b"\xff\xd9"
JPEG_APP0, JPEG_APP1, JPEG_APP2, JPEG_APP12, JPEG_APP13, JPEG_APP14 = 0xE0, 0xE1, 0xE2, 0xEC, 0xED, 0xEE
JPEG_SOF0, JPEG_SOF2, JPEG_SOF9, JPEG_DHT, JPEG_DQT, JPEG_DRI, JPEG_SOS, JPEG_COM, JPEG_DAC, JPEG_DNL = \
    0xC0, 0xC2, 0xC9, 0xC4, 0xDB, 0xDD, 0xDA, 0xFE, 0xCC, 0xDC
# 图片流里不该外发 / 必须留下的哨兵（名字 → 字节）
IMAGE_LEAKS = {
    "image-exif": b"SENTINEL-IMAGE-EXIF",
    "image-xmp": b"SENTINEL-IMAGE-XMP",
    "image-photoshop": b"SENTINEL-IMAGE-PHOTOSHOP",
    "image-app12": b"SENTINEL-IMAGE-APP12",
    "image-comment": b"SENTINEL-IMAGE-COMMENT",
    "image-trailing": b"SENTINEL-IMAGE-TRAILING",
}
IMAGE_KEEPS = {"image-jfif": b"JFIF\x00", "image-icc": b"ICC_PROFILE\x00\x01\x01ICC-KEEP"}
# 图片流里不该外发的哨兵并入 UPLOAD_LEAKS：annotated_pdf 第 1 页带着一张带哨兵的 JPEG，test_main 的线上级用例按这张表查
UPLOAD_LEAKS.update(IMAGE_LEAKS)


def sample_image(mode="RGB", size=(72, 54)) -> Image.Image:
    """各通道取不同方向渐变的小图（水平、垂直、对角线；第四个通道取常数）。不用纯色图——常数块经 JPEG 解回来各通道
    还是那一个值，通道调换了、少一个分量都分不出来，像素比对就没有意义；渐变让每个通道都有可比的内容。"""
    width, height = size
    across = [index * 256 // width for index in range(width)]  # 左 → 右
    down = [index * 256 // height for index in range(height)]  # 上 → 下
    horizontal = bytes(across) * height  # 水平渐变：每一行都一样
    vertical = b"".join(bytes((level,)) * width for level in down)  # 垂直渐变：每一列都一样
    diagonal = bytes((across[x] + down[y]) // 2 for y in range(height) for x in range(width))  # 对角线
    constant = b"\x80" * (width * height)  # 第四个通道取常数
    planes = (horizontal, vertical, diagonal, constant)[:Image.getmodebands(mode)]
    return Image.frombytes(mode, size, b"".join(planes))


def jpeg_of(image: Image.Image, **save_options) -> bytes:
    """编码成 JPEG 字节：质量 80，其余存盘选项（progressive、restart_marker_blocks…）原样交给 Pillow。"""
    buffer = io.BytesIO()
    image.save(buffer, format="JPEG", quality=80, **save_options)
    return buffer.getvalue()


def tagged_jpeg(mode="RGB", **save_options) -> bytes:
    """一张带哨兵的 JPEG：按 mode 取图（"L"、"CMYK" 也支持）编码，在 SOI 之后依次插入带哨兵的 EXIF（APP1）、
    XMP（APP1）、Photoshop 图像资源（APP13）、APP12、ICC（APP2——必须留下的那个，载荷就是
    IMAGE_KEEPS["image-icc"]）、注释（COM），末尾接上 EOI 之后的尾巴。JFIF 段是 Pillow 自己写的。"""
    attached = (jpeg_segment(JPEG_APP1, b"Exif\x00\x00" + IMAGE_LEAKS["image-exif"])
                + jpeg_segment(JPEG_APP1, b"http://ns.adobe.com/xap/1.0/\x00" + IMAGE_LEAKS["image-xmp"])
                + jpeg_segment(JPEG_APP13, b"Photoshop 3.0\x00" + IMAGE_LEAKS["image-photoshop"])
                + jpeg_segment(JPEG_APP12, IMAGE_LEAKS["image-app12"])
                + jpeg_segment(JPEG_APP2, IMAGE_KEEPS["image-icc"])
                + jpeg_segment(JPEG_COM, IMAGE_LEAKS["image-comment"]))
    encoded = jpeg_of(sample_image(mode), **save_options)
    return JPEG_SOI + attached + encoded[len(JPEG_SOI):] + IMAGE_LEAKS["image-trailing"]


def decoded_by_mupdf(data: bytes) -> tuple:
    """MuPDF 解出来的图片：(宽, 高, 分量数, 像素字节)。夹具里的 ICC 段是假的——载荷只有哨兵，不是真的色彩特性文件，
    MuPDF 打不开它会往标准输出报一行错、照常解码；这里关掉打印、清空它的告警攒存（见 quiet_mupdf）。"""
    with quiet_mupdf():
        pixmap = pymupdf.Pixmap(data)
    return pixmap.width, pixmap.height, pixmap.n, pixmap.samples


class JpegStripTest(unittest.TestCase):
    """_strip_jpeg_metadata：JPEG 字节流去掉附属段与第一个 EOI 之后的字节。手工拼的字节序列（不必能解码），
    断言输出逐字节相等；真图片另见 JpegOnRealImagesTest。"""

    def test_drops_exif_xmp_photoshop_app12_and_comment_keeps_the_rest_verbatim_and_cuts_at_eoi(self):
        scan = b"\x12\x34\xff\x00\x56\xff\xd3\x78"  # 扫描数据里的 FF 00（字节填充）与 FF D3（重启标记）都不是标记
        jfif, icc, adobe = (jpeg_segment(JPEG_APP0, b"JFIF\x00\x01\x01\x00\x07"),
                            jpeg_segment(JPEG_APP2, b"ICC_PROFILE\x00\x01\x01ICC-KEEP"),
                            jpeg_segment(JPEG_APP14, b"Adobe\x00\x64\x00\x00\x00\x00"))
        stream = (JPEG_SOI
                  + jpeg_segment(JPEG_APP1, b"Exif\x00\x00SENTINEL-IMAGE-EXIF") + jfif
                  + jpeg_segment(JPEG_APP1, b"http://ns.adobe.com/xap/1.0/\x00SENTINEL-IMAGE-XMP") + icc
                  + jpeg_segment(JPEG_DQT, b"Q") + jpeg_segment(JPEG_SOF0, b"F") + jpeg_segment(JPEG_DHT, b"H") + adobe
                  + jpeg_segment(JPEG_APP12, b"SENTINEL-IMAGE-APP12")
                  + jpeg_segment(JPEG_COM, b"SENTINEL-IMAGE-COMMENT")
                  + jpeg_segment(JPEG_APP13, b"Photoshop 3.0\x00SENTINEL-IMAGE-PHOTOSHOP")
                  + jpeg_segment(JPEG_SOS, b"S") + scan + JPEG_EOI + b"SENTINEL-IMAGE-TRAILING")
        expected = (JPEG_SOI + jfif + icc + jpeg_segment(JPEG_DQT, b"Q") + jpeg_segment(JPEG_SOF0, b"F")
                    + jpeg_segment(JPEG_DHT, b"H") + adobe + jpeg_segment(JPEG_SOS, b"S") + scan + JPEG_EOI)
        self.assertEqual(online_ocr._strip_jpeg_metadata(stream), (expected, False),
                         "常见结构：只删该删的段并截尾，留下的顺序与字节原样，不算少见")

    def test_app_segments_are_kept_only_by_their_identifier(self):
        # 同一个 APP 号，标识不对就不留：APP0 不是 JFIF（JFXX 缩略图）、APP2 不是 ICC（MPF 多图）
        stream = (JPEG_SOI + jpeg_segment(JPEG_APP0, b"JFXX\x00\x10DROP") + jpeg_segment(JPEG_APP2, b"MPF\x00DROP")
                  + jpeg_segment(JPEG_SOF0) + jpeg_segment(JPEG_SOS) + b"\x01" + JPEG_EOI)
        self.assertEqual(online_ocr._strip_jpeg_metadata(stream),
                         (JPEG_SOI + jpeg_segment(JPEG_SOF0) + jpeg_segment(JPEG_SOS) + b"\x01" + JPEG_EOI, False))

    def test_returns_none_when_there_is_nothing_to_remove(self):
        stream = JPEG_SOI + jpeg_segment(JPEG_APP0, b"JFIF\x00") + jpeg_segment(JPEG_SOF0) + jpeg_segment(JPEG_SOS) + b"\x01" + JPEG_EOI
        self.assertEqual(online_ocr._strip_jpeg_metadata(stream), (None, False))

    def test_a_truncated_stream_without_eoi_keeps_its_bytes_to_the_end(self):
        stream = (JPEG_SOI + jpeg_segment(JPEG_COM, b"SENTINEL-IMAGE-COMMENT") + jpeg_segment(JPEG_SOF0)
                  + jpeg_segment(JPEG_SOS) + b"\x01\x02\x03")
        self.assertEqual(online_ocr._strip_jpeg_metadata(stream),
                         (JPEG_SOI + jpeg_segment(JPEG_SOF0) + jpeg_segment(JPEG_SOS) + b"\x01\x02\x03", True),
                         "找不到 EOI：只删段、不截尾；没有 EOI 算少见结构")

    def test_stuffed_bytes_and_restart_markers_inside_the_scan_do_not_end_it(self):
        restarts = b"".join(bytes((0xFF, 0xD0 + index)) for index in range(8))
        scan = b"\xff\x00" + restarts + b"\xff\xff\xff"  # 末尾三个 FF 是下一段标记的填充字节
        stream = JPEG_SOI + jpeg_segment(JPEG_SOF0) + jpeg_segment(JPEG_SOS) + scan \
            + jpeg_segment(JPEG_COM, b"SENTINEL-IMAGE-COMMENT") + JPEG_EOI
        self.assertEqual(online_ocr._strip_jpeg_metadata(stream),
                         (JPEG_SOI + jpeg_segment(JPEG_SOF0) + jpeg_segment(JPEG_SOS) + b"\xff\x00" + restarts + JPEG_EOI, True),
                         "扫描照常读到 COM；COM 连同它前面的填充字节整段删；扫描之后删了段算少见结构")

    def test_fill_bytes_before_the_end_marker_are_left_alone_when_nothing_is_dropped(self):
        restarts = b"".join(bytes((0xFF, 0xD0 + index)) for index in range(8))
        stream = JPEG_SOI + jpeg_segment(JPEG_SOF0) + jpeg_segment(JPEG_SOS) + b"\xff\x00" + restarts + b"\xff\xff" + JPEG_EOI
        self.assertEqual(online_ocr._strip_jpeg_metadata(stream), (None, False), "没有可删的就不改：EOI 前的填充字节照留")

    def test_an_arithmetic_scan_ends_by_its_own_rule(self):
        # 算术编码的扫描里 FF 45、FF 8F、FF 01 都是数据（T.81：FF 后面 ≤ 8F 不是标记）；按霍夫曼规则会把第一个 FF 45 当成标记
        scan = b"\x11\xff\x45\x22\xff\x8f\x33\xff\x01\x44"
        stream = (JPEG_SOI + jpeg_segment(JPEG_SOF9) + jpeg_segment(JPEG_DAC) + jpeg_segment(JPEG_SOS) + scan
                  + jpeg_segment(JPEG_COM, b"SENTINEL") + JPEG_EOI + b"TRAIL")
        self.assertEqual(online_ocr._strip_jpeg_metadata(stream),
                         (JPEG_SOI + jpeg_segment(JPEG_SOF9) + jpeg_segment(JPEG_DAC) + jpeg_segment(JPEG_SOS) + scan + JPEG_EOI, True))

    def test_a_comment_between_the_scans_of_a_progressive_image_is_dropped_and_the_image_is_uncommon(self):
        stream = (JPEG_SOI + jpeg_segment(JPEG_SOF2) + jpeg_segment(JPEG_SOS) + b"\x01"
                  + jpeg_segment(JPEG_COM, b"SENTINEL") + jpeg_segment(JPEG_SOS) + b"\x02" + JPEG_EOI)
        self.assertEqual(online_ocr._strip_jpeg_metadata(stream),
                         (JPEG_SOI + jpeg_segment(JPEG_SOF2) + jpeg_segment(JPEG_SOS) + b"\x01" + jpeg_segment(JPEG_SOS) + b"\x02" + JPEG_EOI,
                          True))

    def test_unknown_markers_are_kept_and_make_the_image_uncommon(self):
        stream = JPEG_SOI + jpeg_segment(JPEG_DNL, b"\x00\x10") + jpeg_segment(JPEG_SOF0) + jpeg_segment(JPEG_SOS) + b"\x01" + JPEG_EOI
        self.assertEqual(online_ocr._strip_jpeg_metadata(stream), (None, True), "没有可删的，但结构少见")

    def test_unreadable_structure_raises(self):
        cases = (("不以 SOI 开头", b"\x00\x01" + JPEG_EOI),
                 ("该是标记的地方不是", JPEG_SOI + b"\x00\x11"),
                 ("段长小于 2", JPEG_SOI + b"\xff\xfe\x00\x01xxxx"),
                 ("段长越过末尾", JPEG_SOI + b"\xff\xfe\x00\x40xxxx"),
                 ("长度字段处就到了末尾", JPEG_SOI + b"\xff\xfe\x00"),
                 ("只有填充字节就到了末尾", JPEG_SOI + b"\xff\xff"))
        for label, stream in cases:
            with self.subTest(label=label), self.assertRaises(ValueError):
                online_ocr._strip_jpeg_metadata(stream)

    # ── 简报之外补的两条（做变异自查时发现上面钉不住）：段长越界的 SOS、扫描之后只有填充字节 ──

    def test_an_out_of_range_scan_header_length_raises_even_when_no_marker_follows(self):
        # 段长越界一律读不出来（方案第 5 节「我的裁定 2」）。别的段段长越界时，下一轮读标记就会抛，删不删这条检查
        # 都一样，上面那两例钉不住它；SOS 不会——段长越界被放过之后，扫描数据一路读到末尾，会被当成「流被截断」
        # 而不是读不出来
        for label, header in (("段长小于 2", b"\xff\xda\x00\x01"), ("段长越过末尾", b"\xff\xda\x00\x40")):
            with self.subTest(label=label), self.assertRaises(ValueError):
                online_ocr._strip_jpeg_metadata(JPEG_SOI + jpeg_segment(JPEG_SOF0) + header + b"\x01\x02\x03")

    def test_only_fill_bytes_after_the_scan_raises(self):
        # 「FF 后面不是 00 也不是 D0–D7 就是标记」：扫描到填充字节就结束了，那后面该是一个标记。只有填充字节就到了
        # 末尾，与 SOI 之后只有填充字节是同一种读不出来（上面「只有填充字节就到了末尾」那一例），不算「找不到 EOI」
        for label, frame in (("霍夫曼编码", jpeg_segment(JPEG_SOF0)), ("算术编码", jpeg_segment(JPEG_SOF9))):
            with self.subTest(label=label), self.assertRaises(ValueError):
                online_ocr._strip_jpeg_metadata(JPEG_SOI + frame + jpeg_segment(JPEG_SOS) + b"\x01\x02" + b"\xff\xff")

    # ── 订正轮（12-02 裁定）：扫描里的重启标记、续扫的收尾规则、少见看的是出现过的每一处帧头 ──

    def test_a_restart_marker_does_not_end_an_arithmetic_scan(self):
        # 算术编码的扫描里，FF D0–D7 是重启标记：只结束一段编码数据，扫描接着往下（T.81），与霍夫曼的扫描同一个
        # 道理——上面「算术编码按它自己的规则找结束」那条没带到重启标记。要是把它当成扫描到此为止，它后面的编码数据
        # 就不是标记了，整张图会被当成读不出来
        stream = (JPEG_SOI + jpeg_segment(JPEG_SOF9) + jpeg_segment(JPEG_DAC) + jpeg_segment(JPEG_SOS)
                  + b"\x11\xff\xd0\x22" + jpeg_segment(JPEG_COM, b"SENTINEL") + JPEG_EOI)
        self.assertEqual(online_ocr._strip_jpeg_metadata(stream),
                         (JPEG_SOI + jpeg_segment(JPEG_SOF9) + jpeg_segment(JPEG_DAC) + jpeg_segment(JPEG_SOS)
                          + b"\x11\xff\xd0\x22" + JPEG_EOI, True))

    def test_fill_bytes_before_a_restart_marker_do_not_end_a_huffman_scan(self):
        # T.81 允许任何标记前面带填充字节，重启标记也一样：FF FF D0 仍在扫描里面，它后面的 02 是编码数据、不是标记。
        # 这是合法的输入，不能当成读不出来。语料里见不到这种结构——算少见，调用方要逐张核对像素（前面的注释段删在
        # 第一张扫描之前，不算少见；这里的 True 只因为带填充字节的重启标记）
        stream = (JPEG_SOI + jpeg_segment(JPEG_COM, b"SENTINEL") + jpeg_segment(JPEG_SOF0) + jpeg_segment(JPEG_SOS)
                  + b"\x01" + b"\xff\xff\xd0" + b"\x02" + JPEG_EOI)
        self.assertEqual(online_ocr._strip_jpeg_metadata(stream),
                         (JPEG_SOI + jpeg_segment(JPEG_SOF0) + jpeg_segment(JPEG_SOS)
                          + b"\x01\xff\xff\xd0\x02" + JPEG_EOI, True))

    def test_fill_bytes_before_a_restart_marker_do_not_end_an_arithmetic_scan(self):
        # 同上，算术编码：FF FF D3 不结束扫描，扫描之后的注释段照常删
        stream = (JPEG_SOI + jpeg_segment(JPEG_SOF9) + jpeg_segment(JPEG_DAC) + jpeg_segment(JPEG_SOS)
                  + b"\x01" + b"\xff\xff\xd3" + b"\x02" + jpeg_segment(JPEG_COM, b"SENTINEL") + JPEG_EOI)
        self.assertEqual(online_ocr._strip_jpeg_metadata(stream),
                         (JPEG_SOI + jpeg_segment(JPEG_SOF9) + jpeg_segment(JPEG_DAC) + jpeg_segment(JPEG_SOS)
                          + b"\x01\xff\xff\xd3\x02" + JPEG_EOI, True))

    def test_a_resumed_scan_ends_by_the_same_rules_as_any_other_scan(self):
        # 续扫与别的扫描是同一个收尾规则：从重启标记之后紧接着的地方往下找；停在一个标记上就照常往下走（EOI 之后的
        # 尾巴照常截掉），到末尾都没遇到标记就是流被截断——不截、算少见（与上面「流被截断、没有 EOI」那条同口径）
        cases = (("重启标记之后紧跟着 EOI，EOI 之后的尾巴照常截掉",
                  JPEG_SOI + jpeg_segment(JPEG_SOF0) + jpeg_segment(JPEG_SOS) + b"\x01" + b"\xff\xff\xd0" + JPEG_EOI
                  + b"trailing",
                  JPEG_SOI + jpeg_segment(JPEG_SOF0) + jpeg_segment(JPEG_SOS) + b"\x01" + b"\xff\xff\xd0" + JPEG_EOI),
                 ("续扫途中到末尾也没遇到标记：流被截断，不截",
                  JPEG_SOI + jpeg_segment(JPEG_SOF0) + jpeg_segment(JPEG_SOS) + b"\x01" + b"\xff\xff\xd0" + b"\x02",
                  None))
        for label, stream, expected in cases:
            with self.subTest(label=label):
                self.assertEqual(online_ocr._strip_jpeg_metadata(stream), (expected, True))

    def test_an_uncommon_frame_header_counts_even_when_a_later_one_is_common(self):
        # 少见看的是出现过的帧头，不是最后一个：算术编码、渐进式的帧头出现过一处，这张图就得核对像素——哪怕它的扫描
        # 之后又跟着一个 SOF0（多帧的流本来就少见）。这里只有一张扫描，「扫描不止一张」那条兜不住它
        for label, frame in (("算术编码", JPEG_SOF9), ("渐进式", JPEG_SOF2)):
            with self.subTest(label=label):
                stream = (JPEG_SOI + jpeg_segment(frame) + jpeg_segment(JPEG_SOS) + b"\x01\x02"
                          + jpeg_segment(JPEG_SOF0) + JPEG_EOI)
                self.assertEqual(online_ocr._strip_jpeg_metadata(stream), (None, True))


class JpegOnRealImagesTest(unittest.TestCase):
    """_strip_jpeg_metadata 用在真图片上：Pillow 编码的五档——基线、渐进式、带重启标记、灰度、CMYK——各塞进带哨兵的
    附属段与 EOI 之后的尾巴；剥离后哨兵一个不在、解码要用的段照留、MuPDF 解出来的像素与原图片相同。"""

    # 档位 → 存盘选项。只有渐进式是少见结构（多张扫描），其余四档都是基线的顺序编码
    VARIANTS = (("基线", {}), ("渐进式", {"progressive": True}), ("带重启标记", {"restart_marker_blocks": 4}),
                ("灰度", {"mode": "L"}), ("CMYK", {"mode": "CMYK"}))

    def test_tagged_images_lose_sentinels_and_decode_to_the_same_pixels(self):
        for label, options in self.VARIANTS:
            with self.subTest(label):
                tagged = tagged_jpeg(**options)
                # 布置自证：哨兵都在；ICC 在每一档里，JFIF 只在前四档里（Pillow 给 CMYK 写的是 Adobe 段、没有 JFIF）；
                # 图解得开
                for name, sentinel in IMAGE_LEAKS.items():
                    self.assertIn(sentinel, tagged, f"布置没生效：原图片流里没有 {name}")
                self.assertIn(IMAGE_KEEPS["image-icc"], tagged, "布置没生效：没有 ICC 段")
                if label == "CMYK":
                    self.assertNotIn(IMAGE_KEEPS["image-jfif"], tagged, "布置没生效：CMYK 不该有 JFIF 段")
                    self.assertIn(b"Adobe", tagged, "布置没生效：CMYK 该有 Adobe 段")
                else:
                    self.assertIn(IMAGE_KEEPS["image-jfif"], tagged, "布置没生效：没有 JFIF 段")
                original = decoded_by_mupdf(tagged)
                self.assertEqual(original[:2], (72, 54), "原图片解得开")

                stripped, uncommon = online_ocr._strip_jpeg_metadata(tagged)

                self.assertIsNotNone(stripped, "有可去掉的，不该原样返回")
                for name, sentinel in IMAGE_LEAKS.items():
                    self.assertNotIn(sentinel, stripped, f"{name} 外发了")
                self.assertIn(IMAGE_KEEPS["image-icc"], stripped, "ICC 段要留下")
                if label == "CMYK":
                    self.assertIn(b"Adobe", stripped, "Adobe 段要留下")
                else:
                    self.assertIn(IMAGE_KEEPS["image-jfif"], stripped, "JFIF 段要留下")
                self.assertTrue(stripped.endswith(JPEG_EOI), "EOI 之后的字节要截掉")
                self.assertEqual(decoded_by_mupdf(stripped), original, "剥离前后解出来的像素不一样")
                self.assertEqual(uncommon, label == "渐进式", "只有渐进式算少见结构")

    def test_a_clean_image_is_left_alone(self):
        self.assertEqual(online_ocr._strip_jpeg_metadata(jpeg_of(sample_image())), (None, False))


# ── 测试 JPEG 2000 构造与解码 ──────────────────────────────────────────────────

JP2_SIGNATURE = b"\x00\x00\x00\x0cjP  \x0d\x0a\x87\x0a"


def jp2_box(kind: bytes, body: bytes = b"") -> bytes:
    """顶层盒子：四字节长度（含头部 8 字节）、四字节类型、载荷。"""
    return (len(body) + 8).to_bytes(4, "big") + kind + body


def jp2_box_wide(kind: bytes, body: bytes) -> bytes:
    """64 位长度的盒子：长度字段写 1，整盒长度（含 16 字节的头）在类型后面的 8 字节里。"""
    return b"\x00\x00\x00\x01" + kind + (len(body) + 16).to_bytes(8, "big") + body


def jp2_box_to_end(kind: bytes, body: bytes) -> bytes:
    """长度写 0 的盒子：直到所在那一层的末尾——顶层是文件末尾，jp2h 里面是 jp2h 的结尾。"""
    return b"\x00\x00\x00\x00" + kind + body


# 拼的 JP2 文件里四个必需的盒子：签名盒子、文件类型、图片头、码流（载荷是占位的，不必能解码）。图片头 jp2h 是套盒子的，
# 里面是两个必需的子盒子 ihdr、colr
JP2_IHDR = jp2_box(b"ihdr", b"KEEP-IHDR")
JP2_COLR = jp2_box(b"colr", b"KEEP-COLR")
JP2_FTYP = jp2_box(b"ftyp", b"jp2 \x00\x00\x00\x00jp2 ")
JP2_HEADER = jp2_box(b"jp2h", JP2_IHDR + JP2_COLR)
JP2_CODESTREAM = jp2_box(b"jp2c", b"\xff\x4f\xff\x51")
JP2_REQUIRED_BOXES = (JP2_SIGNATURE, JP2_FTYP, JP2_HEADER, JP2_CODESTREAM)
# JPEG 2000 容器里不该外发的盒子 → 盒子里的哨兵（zzzz 是不认识的盒子）
JP2_LEAKS = {
    b"xml ": b"SENTINEL-JP2-XML",
    b"uuid": b"SENTINEL-JP2-UUID",
    b"exif": b"SENTINEL-JP2-EXIF",
    b"asoc": b"SENTINEL-JP2-ASOC",
    b"jp2i": b"SENTINEL-JP2-JP2I",
    b"zzzz": b"SENTINEL-JP2-UNKNOWN",
}


def jp2_leak(kind: bytes) -> bytes:
    """带哨兵的盒子：载荷是 JP2_LEAKS 里这个盒子的哨兵。"""
    return jp2_box(kind, JP2_LEAKS[kind])


def jp2_with_extra_boxes() -> bytes:
    """签名 + ftyp + xml(哨兵) + jp2h + uuid(哨兵) + jp2c + exif(哨兵) + asoc(哨兵) + jp2i(哨兵) + 不认识的盒子(哨兵)。"""
    return (JP2_SIGNATURE + JP2_FTYP + jp2_leak(b"xml ") + JP2_HEADER + jp2_leak(b"uuid") + JP2_CODESTREAM
            + jp2_leak(b"exif") + jp2_leak(b"asoc") + jp2_leak(b"jp2i") + jp2_leak(b"zzzz"))


def jp2_clean() -> bytes:
    """一张干净的 JP2 文件（能解码）：sample_image() 用 Pillow 存成 JPEG 2000 的字节。顶层依次是签名、ftyp、jp2h（里面
    是 ihdr、colr 两个子盒子）、jp2c，没有别的盒子。"""
    buffer = io.BytesIO()
    sample_image().save(buffer, format="JPEG2000")
    return buffer.getvalue()


def jp2_find_box(data: bytes, start: int, kind: bytes) -> int:
    """从 start 起按盒子格式找，第一个类型是 kind 的盒子的起点；到头也没有返回 -1。夹具自己走盒子，不借被测的代码。"""
    pos = start
    while pos + 8 <= len(data):
        if data[pos + 4:pos + 8] == kind:
            return pos
        length = int.from_bytes(data[pos:pos + 4], "big")
        if length < 8:  # 走不下去了（长度写 0 或写 1 的盒子这里不去解析）
            break
        pos += length
    return -1


def jp2_tagged() -> bytes:
    """一张顶层带哨兵的 JP2 文件（能解码）：在 jp2_clean() 的 ftyp 之后插入带哨兵的 exif、asoc（里面套一个标签盒子
    lbl  与一个 xml  盒子）、jp2i 三个盒子。MuPDF 认得这三个位置，照常解码；xml 、uuid 放在签名盒子之后它读不出头。"""
    data = jp2_clean()
    assert data.startswith(JP2_SIGNATURE), "夹具：Pillow 存出来的文件不以签名盒子开头"
    ftyp_at = jp2_find_box(data, len(JP2_SIGNATURE), b"ftyp")
    assert ftyp_at >= 0, "夹具：Pillow 存出来的文件里找不到 ftyp 盒子"
    after_ftyp = ftyp_at + int.from_bytes(data[ftyp_at:ftyp_at + 4], "big")
    # asoc 是套盒子的盒子，它的哨兵在里面的两个子盒子里（都以 JP2_LEAKS[b"asoc"] 开头）
    attached = (jp2_leak(b"exif")
                + jp2_box(b"asoc", jp2_box(b"lbl ", JP2_LEAKS[b"asoc"] + b"-LABEL")
                          + jp2_box(b"xml ", JP2_LEAKS[b"asoc"] + b"-XML"))
                + jp2_leak(b"jp2i"))
    return data[:after_ftyp] + attached + data[after_ftyp:]


def jp2_tagged_in_header() -> bytes:
    """一张图片头里带哨兵的 JP2 文件（能解码）：在 jp2_clean() 的 jp2h 里、colr 之后插入一个带哨兵的 xml  盒子，jp2h 的
    长度字段跟着改。MuPDF 对图片头里不认识的子盒子跳过了事，照常解码——只看顶层盒子的剥离会漏掉它。"""
    data = jp2_clean()
    assert data.startswith(JP2_SIGNATURE), "夹具：Pillow 存出来的文件不以签名盒子开头"
    jp2h_at = jp2_find_box(data, len(JP2_SIGNATURE), b"jp2h")
    colr_at = jp2_find_box(data, jp2h_at + 8, b"colr") if jp2h_at >= 0 else -1
    after_colr = colr_at + int.from_bytes(data[colr_at:colr_at + 4], "big") if colr_at >= 0 else -1
    jp2h_end = jp2h_at + int.from_bytes(data[jp2h_at:jp2h_at + 4], "big") if jp2h_at >= 0 else -1
    # 找到的 colr 得真在 jp2h 里面：jp2_find_box 从 jp2h 里找起，里面没有时会走到 jp2h 外面去接着找
    assert 0 <= after_colr <= jp2h_end, "夹具：Pillow 存出来的文件里找不到 jp2h，或它里面没有 colr"
    xml = jp2_leak(b"xml ")
    return (data[:jp2h_at] + (int.from_bytes(data[jp2h_at:jp2h_at + 4], "big") + len(xml)).to_bytes(4, "big")
            + data[jp2h_at + 4:after_colr] + xml + data[after_colr:])


class Jpeg2000StripTest(unittest.TestCase):
    """_strip_jp2_metadata：JPEG 2000 容器（JP2 文件）只留四个必需的顶层盒子，图片头 jp2h 里面的子盒子按白名单走。
    手工拼的盒子序列（不必能解码），断言输出逐字节相等、或没有可去掉的返回 None；读不出来的抛 ValueError。
    真文件的用例在后面。"""

    def test_a_bare_codestream_is_left_alone(self):
        self.assertIsNone(online_ocr._strip_jp2_metadata(b"\xff\x4f\xff\x51" + b"\x00" * 40))

    def test_only_the_four_required_boxes_survive_in_order_and_byte_for_byte(self):
        stripped = online_ocr._strip_jp2_metadata(jp2_with_extra_boxes())
        self.assertEqual(stripped, b"".join(JP2_REQUIRED_BOXES), "只留签名、ftyp、jp2h、jp2c 四个盒子，顺序与字节原样")
        self.assertNotIn(b"SENTINEL", stripped, "附属盒子里的哨兵外发了")

    def test_returns_none_when_there_is_nothing_to_remove(self):
        self.assertIsNone(online_ocr._strip_jp2_metadata(b"".join(JP2_REQUIRED_BOXES)))

    def test_a_last_box_with_length_zero_runs_to_the_end(self):
        first_three = JP2_SIGNATURE + JP2_FTYP + JP2_HEADER
        self.assertIsNone(online_ocr._strip_jp2_metadata(first_three + jp2_box_to_end(b"jp2c", b"\xff\x4f\xff\x51")),
                          "最后一个盒子写长度 0、又是要留的：没有可去掉的")
        trailing = first_three + JP2_CODESTREAM + jp2_box_to_end(b"xml ", b"SENTINEL")
        self.assertEqual(online_ocr._strip_jp2_metadata(trailing), first_three + JP2_CODESTREAM,
                         "写到末尾的附属盒子整个删掉")

    def test_a_box_with_a_64_bit_length_is_handled_whole(self):
        first_two = JP2_SIGNATURE + JP2_FTYP
        uuid = jp2_box_wide(b"uuid", b"S" * 100)
        # 删掉的盒子是 64 位长度：下一个盒子要从它 16 字节的头之后读起
        self.assertEqual(online_ocr._strip_jp2_metadata(first_two + uuid + JP2_HEADER + JP2_CODESTREAM),
                         b"".join(JP2_REQUIRED_BOXES))
        # 同一条流里 jp2c 也写成 64 位长度：留下的盒子原样保留，它后面的盒子照常找得到
        codestream = jp2_box_wide(b"jp2c", b"\xff\x4f\xff\x51")
        stream = first_two + uuid + JP2_HEADER + codestream + jp2_box(b"xml ", b"SENTINEL")
        self.assertEqual(online_ocr._strip_jp2_metadata(stream), first_two + JP2_HEADER + codestream)

    def test_unreadable_structure_raises(self):
        uuid_64bit = b"\x00\x00\x00\x01uuid"  # 64 位长度的盒子头的前 8 字节
        # 「64 位长度小于 16」那一例长度写 8、后面没有别的字节：不拦的话，下一个盒子头会从这 8 字节的长度字段自己身上
        # 读起，读出一个直到末尾的盒子，不抛。「盒子长度小于 8」的第二例也是这个用意：多出来的 4 个字节被当成一个要删的
        # 盒子跳过去，后面恰好是完好的盒子——不拦的话不抛，返回新字节（签名 + ftyp + jp2c，44 字节），零头就这么没了
        cases = (("不以裸码流或签名盒子开头", JP2_FTYP + JP2_CODESTREAM),
                 ("签名盒子的最后一个字节不对", b"\x00\x00\x00\x0cjP  \x0d\x0a\x87\x0b" + JP2_FTYP),
                 ("盒子头不足 8 字节", JP2_SIGNATURE + JP2_FTYP + b"\x00\x00\x00"),
                 ("盒子长度小于 8", JP2_SIGNATURE + b"\x00\x00\x00\x07xml SENTINEL"),
                 ("盒子长度小于 8、后面恰好是完好的盒子",
                  JP2_SIGNATURE + b"\x00\x00\x00\x04" + JP2_FTYP + JP2_CODESTREAM),
                 ("盒子长度越过末尾", JP2_SIGNATURE + b"\x00\x00\x00\x20ftyp" + b"jp2 "),
                 ("64 位长度的头部不足 16 字节", JP2_SIGNATURE + JP2_FTYP + uuid_64bit + b"\x00\x00\x00\x00\x00\x00"),
                 ("64 位长度小于 16", JP2_SIGNATURE + uuid_64bit + b"\x00\x00\x00\x00\x00\x00\x00\x08"),
                 ("64 位长度越过末尾", JP2_SIGNATURE + uuid_64bit + (1 << 40).to_bytes(8, "big") + b"S" * 100))
        for label, data in cases:
            with self.subTest(label=label):
                with self.assertRaises(ValueError) as raised:
                    online_ocr._strip_jp2_metadata(data)
                self.assertEqual(str(raised.exception), online_ocr._UPLOAD_JP2_UNREADABLE)

    def test_a_real_file_with_extra_boxes_still_decodes_to_the_same_pixels(self):
        tagged = jp2_tagged()
        for kind in (b"exif", b"asoc", b"jp2i"):  # 布置自证：三个带哨兵的盒子都在
            self.assertIn(JP2_LEAKS[kind], tagged, f"布置没生效：原文件里没有 {kind!r} 的哨兵")
        original = decoded_by_mupdf(tagged)
        self.assertEqual(original[:2], (72, 54), "原文件解得开")

        stripped = online_ocr._strip_jp2_metadata(tagged)

        self.assertIsNotNone(stripped, "有可去掉的，不该原样返回")
        for kind in (b"exif", b"asoc", b"jp2i"):
            self.assertNotIn(JP2_LEAKS[kind], stripped, f"{kind!r} 外发了")
        self.assertNotIn(b"SENTINEL", stripped, "asoc 里套着的标签、XML 外发了")
        self.assertEqual(decoded_by_mupdf(stripped), original, "剥离前后解出来的像素不一样")
        # 留下的盒子字节原样：与没插过哨兵的干净文件一模一样；干净文件本身没有可去掉的
        self.assertEqual(stripped, jp2_clean(), "剥离后该与干净存出来的字节逐字节相同")
        self.assertIsNone(online_ocr._strip_jp2_metadata(jp2_clean()), "干净文件没有可去掉的")

    # ── 图片头 jp2h 里面的子盒子 ──

    def test_inside_the_image_header_only_the_required_child_boxes_survive_byte_for_byte(self):
        header = jp2_box(b"jp2h", JP2_IHDR + JP2_COLR + jp2_leak(b"xml ") + jp2_leak(b"uuid"))
        stream = JP2_SIGNATURE + JP2_FTYP + jp2_leak(b"exif") + header + JP2_CODESTREAM
        stripped = online_ocr._strip_jp2_metadata(stream)
        self.assertEqual(stripped, b"".join(JP2_REQUIRED_BOXES),
                         "顶层只留四个；jp2h 里只留 ihdr、colr，它的长度字段跟着改小；留下的字节原样")
        self.assertNotIn(b"SENTINEL", stripped, "图片头里的哨兵外发了")

    def test_a_leak_box_as_the_first_child_of_the_image_header_is_stripped(self):
        # 第一个子盒子就被删：截出来的第一截是空的，「删没删过」不能拿 pieces 当标记；顶层不这样——第一截含签名盒子
        first_two = JP2_SIGNATURE + JP2_FTYP
        header = jp2_box(b"jp2h", jp2_leak(b"xml ") + JP2_IHDR)
        stripped = online_ocr._strip_jp2_metadata(first_two + header + JP2_CODESTREAM)
        self.assertEqual(stripped, first_two + jp2_box(b"jp2h", JP2_IHDR) + JP2_CODESTREAM,
                         "第一个子盒子是附属盒子：删掉它、jp2h 长度改小，后面的 ihdr 原样")
        self.assertNotIn(b"SENTINEL", stripped, "图片头第一个子盒子里的哨兵外发了")
        # 顶层对称的形状（签名盒子之后第一个顶层盒子就被删）一并断言；顶层两种标记写法行为相同，这条不区分它们
        top_level = JP2_SIGNATURE + jp2_leak(b"xml ") + JP2_FTYP + JP2_HEADER + JP2_CODESTREAM
        self.assertEqual(online_ocr._strip_jp2_metadata(top_level), b"".join(JP2_REQUIRED_BOXES),
                         "顶层第一个盒子就被删同样剥得掉")

    def test_returns_none_when_the_image_header_has_nothing_to_remove_either(self):
        required = (b"ihdr", b"bpcc", b"colr", b"pclr", b"cmap", b"cdef")
        header = jp2_box(b"jp2h", b"".join(jp2_box(kind) for kind in required))
        self.assertIsNone(online_ocr._strip_jp2_metadata(JP2_SIGNATURE + JP2_FTYP + header + JP2_CODESTREAM),
                          "六个必需的子盒子都要留下，少留任何一个就不是「没有可去掉的」")

    def test_a_child_box_with_a_64_bit_length_is_handled_whole(self):
        first_two = JP2_SIGNATURE + JP2_FTYP
        # 删掉的子盒子是 64 位长度：下一个子盒子要从它 16 字节的头之后读起
        header = jp2_box(b"jp2h", JP2_IHDR + jp2_box_wide(b"uuid", b"S" * 100) + JP2_COLR)
        self.assertEqual(online_ocr._strip_jp2_metadata(first_two + header + JP2_CODESTREAM),
                         b"".join(JP2_REQUIRED_BOXES))
        # 留下的子盒子是 64 位长度：原样保留
        ihdr = jp2_box_wide(b"ihdr", b"KEEP-IHDR")
        header = jp2_box(b"jp2h", ihdr + jp2_leak(b"xml "))
        self.assertEqual(online_ocr._strip_jp2_metadata(first_two + header + JP2_CODESTREAM),
                         first_two + jp2_box(b"jp2h", ihdr) + JP2_CODESTREAM)
        # jp2h 自己是 64 位长度：删过子盒子之后，改的是类型后面那 8 字节的长度字段
        header = jp2_box_wide(b"jp2h", JP2_IHDR + jp2_leak(b"xml "))
        self.assertEqual(online_ocr._strip_jp2_metadata(first_two + header + JP2_CODESTREAM),
                         first_two + jp2_box_wide(b"jp2h", JP2_IHDR) + JP2_CODESTREAM)

    def test_a_last_child_box_with_length_zero_runs_to_the_end_of_the_image_header(self):
        first_two = JP2_SIGNATURE + JP2_FTYP
        # 写长度 0 的子盒子只到 jp2h 的结尾为止，不吞后面的 jp2c；顶层末尾那个才是直到文件末尾
        header = jp2_box(b"jp2h", JP2_IHDR + JP2_COLR + jp2_box_to_end(b"xml ", b"SENTINEL"))
        stream = first_two + header + JP2_CODESTREAM + jp2_box_to_end(b"uuid", b"SENTINEL")
        self.assertEqual(online_ocr._strip_jp2_metadata(stream), b"".join(JP2_REQUIRED_BOXES))
        # 写长度 0 的子盒子是要留的、又是 jp2h 的最后一个：没有可去掉的
        header = jp2_box(b"jp2h", JP2_IHDR + jp2_box_to_end(b"colr", b"KEEP-COLR"))
        self.assertIsNone(online_ocr._strip_jp2_metadata(first_two + header + JP2_CODESTREAM))

    def test_an_unreadable_child_box_raises(self):
        # 子盒子的长度以 jp2h 的结尾为界：colr 写 100，在 jp2h 里只占 20 字节，而文件在那之后还有一百多字节
        oversized = (100).to_bytes(4, "big") + b"colr" + b"C" * 12
        headers = (("子盒子头不足 8 字节", jp2_box(b"jp2h", JP2_IHDR + b"\x00\x00\x00")),
                   ("子盒子长度小于 8", jp2_box(b"jp2h", JP2_IHDR + b"\x00\x00\x00\x07xml SENTINEL")),
                   ("子盒子长度越过 jp2h 的结尾", jp2_box(b"jp2h", JP2_IHDR + oversized)),
                   ("64 位的子盒子头部不足 16 字节",
                    jp2_box(b"jp2h", JP2_IHDR + b"\x00\x00\x00\x01uuid" + b"\x00\x00\x00\x00\x00\x00")))
        for label, header in headers:
            with self.subTest(label=label):
                with self.assertRaises(ValueError) as raised:
                    online_ocr._strip_jp2_metadata(JP2_SIGNATURE + JP2_FTYP + header + JP2_CODESTREAM
                                                   + jp2_box(b"xml ", b"X" * 100))
                self.assertEqual(str(raised.exception), online_ocr._UPLOAD_JP2_UNREADABLE)

    def test_a_real_file_with_a_sentinel_inside_the_image_header_is_stripped_back_to_the_clean_bytes(self):
        tagged = jp2_tagged_in_header()
        clean = jp2_clean()
        self.assertIn(JP2_LEAKS[b"xml "], tagged, "布置没生效：图片头里没有带哨兵的 xml 盒子")
        self.assertNotIn(JP2_LEAKS[b"xml "], clean, "布置没生效：干净文件里不该有这个哨兵")
        original = decoded_by_mupdf(tagged)
        self.assertEqual(original[:2], (72, 54), "原文件解得开")

        stripped = online_ocr._strip_jp2_metadata(tagged)

        self.assertEqual(stripped, clean, "剥离后该与干净存出来的字节逐字节相同（jp2h 的长度字段也改了回来）")
        self.assertEqual(decoded_by_mupdf(stripped), original, "剥离前后解出来的像素不一样")


class UploadSubPdfTest(unittest.TestCase):
    """build_upload_pdf：上传用子 PDF 里注释的去留（R-52）。直接调它把类型矩阵铺全；端点实际收到什么，
    test_main 经整条 /ocr 另有线上级用例。"""

    def build(self, source: bytes, *ranges) -> bytes:
        doc = pymupdf.open(stream=source, filetype="pdf")
        try:
            return online_ocr.build_upload_pdf(doc, ranges)
        finally:
            doc.close()

    @staticmethod
    def of_subtype(uploaded: bytes, subtype: str) -> list:
        return [entry for entry in upload_annotations(uploaded) if entry[1] == subtype]

    @staticmethod
    def open(data: bytes):
        return pymupdf.open(stream=data, filetype="pdf")

    # ── 类型矩阵 ────────────────────────────────────────────────────────────────

    def test_whitelisted_markup_types_are_kept_and_lose_invisible_keys(self):
        upload = self.build(annotated_pdf(), (0, 0))
        entries = upload_annotations(upload)
        self.assertEqual([subtype for _, subtype, _, _ in entries], KEPT_SUBTYPES)
        for _, subtype, keys, _ in entries:
            if subtype == "Widget":
                continue  # 表单字段另有一条用例
            with self.subTest(subtype=subtype):
                hidden = MARKUP_HIDDEN_KEYS & set(keys)
                if "AP" not in keys:
                    # 没有外观流的自由文本：页面上显示的就是 /Contents 这段文字，这一条用例允许它留下
                    # （显示的留下、隐藏的不留，另有一条用例）
                    self.assertEqual(subtype, "FreeText")
                    self.assertLessEqual(hidden, {"Contents"}, sorted(hidden))
                else:
                    self.assertEqual(hidden, set(), sorted(hidden))
                    self.assertIn("Rect", keys, "位置还在")

    def test_non_whitelisted_types_are_dropped_entirely(self):
        upload = self.build(annotated_pdf(), (0, 0))
        kept = {subtype for _, subtype, _, _ in upload_annotations(upload)}
        for subtype in DROPPED_SUBTYPES + ("Text", "FileAttachment", "Link"):
            with self.subTest(subtype=subtype):
                self.assertNotIn(subtype, kept)
        self.assertEqual(len(upload_annotations(upload)), len(KEPT_SUBTYPES), "页面上只剩白名单里的那些")

    def test_unlisted_subtype_is_dropped_by_default(self):
        # 白名单里没有的类型默认不带：/Watermark（PDF 规范里有）、/Cobalt（规范里没有，MuPDF 也不认识）
        doc = pymupdf.open()
        page = doc.new_page()
        page.insert_text((72, 96), "MARK-0")
        xrefs = []
        for left in (72, 200, 340):
            annot = page.add_freetext_annot(pymupdf.Rect(left, 200, left + 100, 220), "TEXT")
            annot.update()
            xrefs.append(annot.xref)
        doc.xref_set_key(xrefs[1], "Subtype", "/Watermark")
        doc.xref_set_key(xrefs[2], "Subtype", "/Cobalt")
        source = doc.tobytes()
        doc.close()

        upload = self.build(source, (0, 0))
        self.assertEqual([subtype for _, subtype, _, _ in upload_annotations(upload)], ["FreeText"], "只剩没改过类型的那一条")

    def test_links_are_not_carried(self):
        upload = self.build(annotated_pdf(), (0, 0))
        self.assertNotIn("Link", {subtype for _, subtype, _, _ in upload_annotations(upload)})
        self.assertNotIn(UPLOAD_LEAKS["link-uri"], upload, "外链地址")
        self.assertEqual(object_hits(upload, {"link-uri": UPLOAD_LEAKS["link-uri"]}), [])
        with pymupdf.open(stream=upload, filetype="pdf") as doc:
            self.assertEqual(doc[0].get_links(), [])

    def test_reply_annotations_never_carry_their_comment(self):
        # 带回复关系（/IRT）的批注现在重建时就不被 insert_pdf 带过来（PyMuPDF 的既有行为，页面上会少这一条——
        # 处理之前就是这样）；万一将来带过来了，批注文字、批注人与回复关系也得去掉
        upload = self.build(annotated_pdf(), (0, 0))
        self.assertNotIn(UPLOAD_LEAKS["reply-comment"], upload)
        self.assertNotIn(UPLOAD_LEAKS["reply-author"], upload)
        for _, _, keys, _ in upload_annotations(upload):
            self.assertFalse({"IRT", "RT"} & set(keys), sorted(keys))

    def test_pages_are_appended_without_links(self):
        # 链接有两道闸：insert_pdf(links=0) 不带；白名单那一道也会把 /Link 当不在名单里的类型丢掉——所以去掉
        # links=0 时「链接哨兵不在上传里」那条用例并不会红。这一条钉住 links=0 本身
        calls = []
        original = pymupdf.Document.insert_pdf

        def spy(doc, docsrc, *args, **kwargs):
            calls.append(kwargs)
            return original(doc, docsrc, *args, **kwargs)

        with patch.object(pymupdf.Document, "insert_pdf", spy):
            self.build(annotated_pdf(), (0, 0), (2, 2))
        self.assertEqual([(call["from_page"], call["to_page"], call.get("links")) for call in calls],
                         [(0, 0, 0), (2, 2, 0)])

    # ── 表单字段 ────────────────────────────────────────────────────────────────

    def test_widget_keeps_name_value_and_appearance_but_loses_actions_and_tooltips(self):
        upload = self.build(annotated_pdf(), (0, 0))
        widget = [entry for entry in self.of_subtype(upload, "Widget") if entry[2]["T"] == "leaf1"]  # 另外两个是签名域
        self.assertEqual(len(widget), 1)
        keys, xref = widget[0][2], widget[0][3]
        self.assertEqual((keys["T"], keys["V"]), ("leaf1", "FORM-VALUE-KEEP"))
        self.assertIn("AP", keys, "外观还在")
        self.assertIn("Rect", keys, "位置还在")
        self.assertEqual(FIELD_HIDDEN_KEYS & set(keys), set(), sorted(FIELD_HIDDEN_KEYS & set(keys)))
        # 上级字段跟着留下（字段名靠它拼出来），它上面的悬浮说明、脚本、种子值与缺省值同样去掉；表单字典的 /Fields 里
        # 是它和另一个留下了字段的上级字段（签名域的 sig_group），别的上级字段（隐藏字段的）不在
        tree = form_tree(upload)
        parent = int(keys["Parent"].split()[0])
        self.assertEqual(tree[parent]["T"], "group")
        self.assertEqual(FIELD_HIDDEN_KEYS & set(tree[parent]), set())
        self.assertEqual(tree[parent]["Kids"], f"[{xref} 0 R]")
        listed = set(indirect_refs(tree["acroform"]["Fields"]))
        self.assertEqual(listed, {xref for xref, keys in tree.items() if xref != "acroform" and "Parent" not in keys},
                         "表单字典的 /Fields 是树上没有上级字段的节点：它，另两个签名域自己的与上级的")
        self.assertIn(parent, listed)
        self.assertEqual({tree[xref]["T"] for xref in listed - {parent}}, {"sig_group", "sig_own"})

    HIDDEN_NAME_KEYS = ("highlight-nm", "highlight-exdata", "field-nm", "field-exdata", "field-rv", "parent-nm", "parent-rv")

    def test_kept_annotations_lose_their_name_and_external_data_and_fields_also_their_rich_value(self):
        # 不显示任何东西的键：注释名 /NM、外部数据字典 /ExData——留下来的批注与表单字段（含上级字段）都去掉；表单字段
        # 另加富文本值 /RV（不是显示中的那个值）。按解压后的内容查；高亮的外观、字段的字段名与填写值照旧在
        names = self.HIDDEN_NAME_KEYS
        source = annotated_pdf()
        assert_source_carries_every_sentinel(self, source)
        self.assertEqual(sorted(object_hits(plain_rebuild(source, (0, 0)), {name: UPLOAD_LEAKS[name] for name in names})),
                         sorted(names), "布置自证：不处理的话都在")
        upload = self.build(source, (0, 0))
        for name in names:
            self.assertNotIn(UPLOAD_LEAKS[name], upload, name)
        self.assertEqual(object_hits(upload, {name: UPLOAD_LEAKS[name] for name in names}), [], "解压后逐对象查")
        highlight = self.of_subtype(upload, "Highlight")
        self.assertEqual(len(highlight), 1)
        self.assertIn("AP", highlight[0][2], "高亮的外观还在")
        self.assertIn("Rect", highlight[0][2], "位置还在")
        self.assertEqual({"NM", "ExData"} & set(highlight[0][2]), set())
        widget = [entry for entry in self.of_subtype(upload, "Widget") if entry[2]["T"] == "leaf1"][0][2]  # 另外两个是签名域
        self.assertEqual((widget["T"], widget["V"]), ("leaf1", "FORM-VALUE-KEEP"), "字段的字段名与填写值还在")
        self.assertIn("AP", widget, "字段的外观还在")
        self.assertEqual({"NM", "ExData", "RV"} & set(widget), set())
        for xref, keys in form_tree(upload).items():
            self.assertEqual({"NM", "ExData", "RV"} & set(keys), set(), (xref, keys))
        self.assertTrue(drawn_somewhere_in(upload, 0, FIELD_RECT), "字段的填写值在页面上画得出来")

    def test_fields_of_pages_outside_the_upload_are_not_carried(self):
        # 追加第 1 页时 PyMuPDF 把它的上级字段连同全部 /Kids（第 2、3 页的兄弟字段）一起带进来
        upload = self.build(annotated_pdf(), (0, 0))
        self.assertEqual(form_values(upload), ["FORM-VALUE-KEEP"])
        self.assertEqual(object_hits(upload, {"sibling-value": b"SIBLING-VALUE-"}), [], "没被追加的页上的字段值")

        upload = self.build(annotated_pdf(), (0, 0), (2, 2))  # 两段：第 1、3 页
        self.assertEqual(form_values(upload), ["FORM-VALUE-KEEP", "SIBLING-VALUE-PAGE-3"])
        self.assertNotIn(b"SIBLING-VALUE-PAGE-2", upload, "两段之间的第 2 页不在上传里")

    def test_form_dictionary_keeps_only_what_displaying_the_fields_needs(self):
        # 表单字典是 PyMuPDF 整个深拷贝过来的：上面的 XFA（整份表单的 XML 定义）、关联文件、没列进白名单的键都不显示
        # 任何东西，不带；表单字段（字段名、填写值）原样
        source = annotated_pdf()
        untreated = form_tree(plain_rebuild(source, (0, 2)))["acroform"]
        self.assertTrue({"XFA", "AF", "ZSNote", "CO"} <= set(untreated), "布置自证：不处理的话，XFA、关联文件、自定义键、计算顺序都在")
        upload = self.build(source, (0, 2))
        self.assertEqual(set(form_tree(upload)["acroform"]), ACROFORM_KEEP_KEYS)
        self.assertEqual(object_hits(upload, {name: UPLOAD_LEAKS[name] for name in (
            "form-xfa", "form-dictionary-af", "form-dictionary-note", "associated-file-name", "associated-file-bytes")}), [])
        self.assertEqual(widgets_by_page(upload), widgets_by_page(source), "表单字段（字段名、填写值）原样")

    def test_form_dictionary_keys_that_displaying_the_fields_needs_are_kept_as_they_are(self):
        # 白名单里的键原值留下——/NeedAppearances 是 true 也照留。/Fields 指向的对象号在上传件里另编，不比它的值
        values = ACROFORM_KEEP_KEYS - {"Fields"}
        for need_appearances in ("false", "true"):
            with self.subTest(need_appearances=need_appearances):
                doc = pymupdf.open(stream=annotated_pdf(), filetype="pdf")
                acroform = int(doc.xref_get_key(doc.pdf_catalog(), "AcroForm")[1].split()[0])
                doc.xref_set_key(acroform, "NeedAppearances", need_appearances)
                source = doc.tobytes()
                doc.close()
                before = form_tree(source)["acroform"]
                self.assertEqual(set(before), ACROFORM_KEEP_KEYS | {"XFA", "AF", "ZSNote"}, "布置自证：源 PDF 的表单字典上该有的键都在")
                kept = form_tree(self.build(source, (0, 0)))["acroform"]
                self.assertEqual({key: kept[key] for key in values}, {key: before[key] for key in values})

    def test_form_dictionary_only_references_fields_that_are_still_on_the_pages(self):
        # 表单字典与字段树里的引用（/Fields、/CO、/Kids、/Parent）都落在保留下来的节点上，不指向别的对象
        for ranges in (((0, 0),), ((0, 2),)):
            with self.subTest(ranges=ranges):
                upload = self.build(annotated_pdf(), *ranges)
                tree = form_tree(upload)
                nodes = {xref for xref in tree if xref != "acroform"}
                on_page = upload_annotations(upload)
                widgets = {xref for _, subtype, _, xref in on_page if subtype == "Widget"}
                parents = {int(keys["Parent"].split()[0]) for _, subtype, keys, _ in on_page
                           if subtype == "Widget" and "Parent" in keys}
                # 不挂在字段树上、表单字典 /Fields 里也没有它的字段（夹具第 2 页的必填字段）不在树上
                unlisted = {xref for _, subtype, _, xref in on_page if subtype == "Widget" and xref not in nodes}
                self.assertEqual(nodes, widgets - unlisted | parents, "树上的节点 = 页上的字段 + 它们的上级字段，不多不少")
                for xref in parents:
                    self.assertTrue(set(indirect_refs(tree[xref]["Kids"])) <= widgets, (xref, tree[xref]["Kids"]))
                for xref, keys in tree.items():
                    for key in ("Fields", "CO", "Kids", "Parent"):
                        self.assertTrue(set(indirect_refs(keys.get(key, ""))) <= nodes, (xref, key, keys.get(key)))

    # ── 没有外观流的自由文本 ──────────────────────────────────────────────────────

    def test_freetext_keeps_its_displayed_text_only_when_that_text_is_what_the_page_shows(self):
        upload = self.build(annotated_pdf(), (0, 0))
        shown = self.of_subtype(upload, "FreeText")[-1]  # 源 PDF 最后放的那条显示中的、没有外观流的自由文本
        self.assertEqual((shown[2]["F"], shown[2]["Contents"]), ("4", "FREETEXT-NOAP-KEEP"), "显示的那条：正文留下")
        self.assertEqual((MARKUP_HIDDEN_KEYS - {"Contents"}) & set(shown[2]), set(), "批注人与悬浮说明照样去掉")

    # ── 不显示的注释与表单字段 ──────────────────────────────────────────────────────

    HIDDEN_TEXTS = ("hidden-freetext-text", "hidden-freetext-invisible-text", "hidden-freetext-hidden-text", "hidden-freetext-noview-text")
    NOT_DISPLAYED = 0x1 | 0x2 | 0x20  # 注释标志：Invisible、Hidden、NoView

    def assert_nothing_not_displayed_is_left(self, upload: bytes, label: str) -> None:
        for _, subtype, keys, _ in upload_annotations(upload):
            self.assertEqual(int(keys["F"]) & self.NOT_DISPLAYED if "F" in keys else 0, 0, f"{label}：{subtype} 带着不显示的标志")

    def test_annotations_that_are_not_displayed_are_not_carried(self):
        # 注释标志 /F 带 Invisible、Hidden、NoView 任一位的注释整条不带。这个版本的 PyMuPDF 建自由文本时就生成外观流，
        # 文字在外观流里——只去掉 /Contents 拦不住，所以整条不带；按解压后的内容查
        source = annotated_pdf()
        untreated = plain_rebuild(source, (0, 0))
        self.assertEqual(len(self.of_subtype(untreated, "FreeText")), 6, "布置自证：不处理的话，六条自由文本都在")
        self.assertEqual(sorted(object_hits(untreated, {name: UPLOAD_LEAKS[name] for name in self.HIDDEN_TEXTS})), sorted(self.HIDDEN_TEXTS),
                         "布置自证：不处理的话，隐藏的文字都在上传件里（解压后）")
        upload = self.build(source, (0, 0))
        self.assertEqual(object_hits(upload, {name: UPLOAD_LEAKS[name] for name in self.HIDDEN_TEXTS}), [])
        self.assertEqual([(keys["F"], keys.get("Contents")) for _, _, keys, _ in self.of_subtype(upload, "FreeText")],
                         [("4", None), ("4", "FREETEXT-NOAP-KEEP")], "同一页上正常显示的两条自由文本仍在")
        self.assert_nothing_not_displayed_is_left(upload, "第 1 页")

    def test_form_fields_that_are_not_displayed_are_not_carried(self):
        # 注释标志 Hidden 的表单字段整条不带：填写值与外观流都不带。字段树随之收口——它的上级字段不进 /Fields
        source = annotated_pdf()
        self.assertFalse(drawn_somewhere_in(source, 0, HIDDEN_FIELD_RECT), "布置自证：隐藏的字段在页面上确实没画出来")
        untreated = plain_rebuild(source, (0, 0))
        self.assertEqual(object_hits(untreated, {"hidden-field-value": UPLOAD_LEAKS["hidden-field-value"]}),
                         ["hidden-field-value"], "布置自证：不处理的话，隐藏字段的填写值在上传件里")
        upload = self.build(source, (0, 0))
        self.assertEqual(object_hits(upload, {"hidden-field-value": UPLOAD_LEAKS["hidden-field-value"]}), [])
        self.assertEqual([widget.field_name for widget in self.open(upload)[0].widgets()],
                         ["group.leaf1", "sig_own", "sig_group.sig_inherited"], "同一页上正常显示的字段仍在")
        self.assertNotIn("hidden_group", [keys.get("T") for keys in form_tree(upload).values()], "隐藏字段的上级字段不在字段树上")
        self.assert_nothing_not_displayed_is_left(upload, "第 1 页")

    def test_fields_that_are_required_are_displayed_and_so_are_carried(self):
        # 字段标志 /Ff 里没有隐藏位：值 2 是 Required（必填），带它的字段照常显示（PDF 规范 ISO 32000-1 表 221）。
        # 页面上看得见的填写值要留给识别——表单字段带不带，也只看注释标志 /F
        source = annotated_pdf()
        self.assertTrue(drawn_somewhere_in(source, 1, REQUIRED_FIELD_RECT), "布置自证：必填的字段在页面上画出来了")
        upload = self.build(source, (1, 1))
        self.assertEqual(widgets_by_page(upload), {1: [("group.leaf2", "SIBLING-VALUE-PAGE-2"), ("required_field", REQUIRED_FIELD_VALUE)]})
        self.assertIn(REQUIRED_FIELD_VALUE.encode(), upload)
        self.assertTrue(drawn_somewhere_in(upload, 0, REQUIRED_FIELD_RECT), "上传件里它也画得出来")

    def test_when_every_field_on_the_page_is_hidden_the_form_dictionary_still_gets_treated(self):
        # 页上的字段全被摘掉时，追加时带进上传件的表单字典还在（连同它的 XFA）：照样按白名单收，/Fields 收成空数组。
        # 表单字典不整个删——没有外观流的自由文本要靠它 /DR 里的字体现画
        doc = pymupdf.open()
        page = doc.new_page()
        hidden = _add_text_widget(page, "only_field", "HIDDEN-ONLY-VALUE", pymupdf.Rect(72, 200, 400, 240))
        doc.xref_set_key(hidden, "F", "2")
        catalog = doc.pdf_catalog()
        xfa = doc.get_new_xref()
        doc.update_object(xfa, "<<>>")
        doc.update_stream(xfa, XFA_BYTES)
        acroform = doc.get_new_xref()
        doc.update_object(acroform, doc.xref_get_key(catalog, "AcroForm")[1])
        doc.xref_set_key(acroform, "XFA", f"{xfa} 0 R")
        doc.xref_set_key(catalog, "AcroForm", f"{acroform} 0 R")
        source = doc.tobytes()
        doc.close()
        self.assertEqual(len(self.of_subtype(plain_rebuild(source, (0, 0)), "Widget")), 1, "布置自证：不处理的话，隐藏的字段在上传件里")

        upload = self.build(source, (0, 0))
        self.assertEqual(upload_annotations(upload), [], "页上没有留下任何注释")
        self.assertEqual(form_tree(upload)["acroform"]["Fields"], "[]")
        self.assertEqual(object_hits(upload, {"form-xfa": UPLOAD_LEAKS["form-xfa"]}), [])

    # ── 图层（可选内容）──────────────────────────────────────────────────────────

    LAYER_CLOSED = ("off-freetext", "off-freetext-noap", "off-field", "off-field-own")  # 关闭图层里的四条
    LAYER_DROPPED = LAYER_CLOSED + ("on-freetext", "member-freetext", "inline-freetext")  # 另加：打开图层里的、
    # /OC 指图层成员字典的、/OC 直接写成字典的
    LAYER_KEPT = ("normal-freetext", "null-oc-freetext", "normal-field")  # 处理后页上剩下的三条，按页上的顺序（表单字段排在末尾）

    def test_a_closed_layer_is_invisible_in_the_source_and_shows_up_in_an_untreated_rebuild(self):
        # 布置自证：关闭图层里的四条在源页面上没画出来；insert_pdf 之后的子 PDF 不带 OCProperties（图层配置在目录上，
        # 不跟着页走），它们就都画出来了——只看注释标志 /F 拦不住
        source = layer_pdf()
        self.assertEqual(sorted(layer_rows(source)), sorted(LAYER_ROWS), "布置自证：十条都在源页面上")
        self.assertEqual(sorted(object_hits(source, LAYER_LEAKS)), sorted(LAYER_LEAKS), "布置自证：不该外发的哨兵都在源 PDF 里")
        self.assertEqual(sorted(object_hits(source, LAYER_KEEPS)), sorted(LAYER_KEEPS), "布置自证：要留下的也在源 PDF 里")
        for label in LAYER_ROWS:
            self.assertEqual(drawn_somewhere_in(source, 0, LAYER_RECTS[label]), label not in self.LAYER_CLOSED,
                             f"布置自证：{label} 在源页面上{'没' if label in self.LAYER_CLOSED else '画'}出来")

        untreated = plain_rebuild(source, (0, 0))
        with self.open(untreated) as doc:
            self.assertEqual(doc.xref_get_key(doc.pdf_catalog(), "OCProperties")[0], "null", "重建出来的子 PDF 不带图层配置")
            self.assertEqual([doc[0].get_text(clip=LAYER_RECTS[label]).strip() for label in ("off-freetext", "off-freetext-noap")],
                             [LAYER_LEAKS["layer-off-freetext-text"].decode(), LAYER_LEAKS["layer-off-freetext-noap-text"].decode()],
                             "关闭图层里的两条自由文本画出来了")
        # 图层配置名本来就不跟来（配置在源文档的目录上）；图层里的文字、填写值、经注释的 /OC 带过来的图层名都在
        self.assertEqual(sorted(object_hits(untreated, LAYER_LEAKS)), sorted(set(LAYER_LEAKS) - {"layer-config-name"}),
                         "布置自证：不处理的话，图层里的内容都在")

    def test_annotations_in_a_layer_are_not_carried_whatever_the_layer_state(self):
        # 带 /OC 的注释整条不带：关闭图层里的（照留的话到了识别端就显示出来了），打开图层里的、/OC 指图层成员字典的、
        # /OC 直接写成字典的也一样——上传件不带 OCProperties，没有判断图层可见性的依据。/OC 显式写成 null 的等于没有 /OC
        source = layer_pdf()
        pymupdf.TOOLS.reset_mupdf_warnings()
        upload = self.build(source, (0, 0))
        self.assertEqual(layer_rows(upload), list(self.LAYER_KEPT), "页上只剩不在图层里的三条")
        for name, needle in LAYER_LEAKS.items():
            self.assertNotIn(needle, upload, name)
        self.assertEqual(object_hits(upload, LAYER_LEAKS), [], "解压后逐对象查：图层里的文字与填写值、图层名都不在")
        self.assertEqual(sorted(object_hits(upload, LAYER_KEEPS)), sorted(LAYER_KEEPS), "同页不在图层里的照常带")
        with self.open(upload) as doc:
            self.assertEqual(doc.xref_get_key(doc.pdf_catalog(), "OCProperties")[0], "null", "上传件不带图层配置")
            for label in LAYER_ROWS:
                self.assertEqual(drawn_somewhere_in(upload, 0, LAYER_RECTS[label]), label in self.LAYER_KEPT, label)
            self.assertEqual(pymupdf.TOOLS.mupdf_warnings(), "", "构建、打开、渲染都不产生 MuPDF 告警")

    def test_fields_in_a_layer_are_removed_from_the_field_tree(self):
        # 字段树随之收口：图层里的字段不在页上，也就不在上级字段的 /Kids 里；它独占的上级字段不进 /Fields
        source = layer_pdf()
        self.assertEqual(sorted(name for name, _ in widgets_by_page(source)[1]),
                         ["SENTINEL-LAYER-OFF-PARENT.layer_hidden_own", "layer_group.layer_hidden", "layer_group.layer_normal"],
                         "布置自证：源 PDF 的页上三个字段都挂着（图层里的也在 /Annots 里）")
        upload = self.build(source, (0, 0))
        self.assertEqual(widgets_by_page(upload), {1: [("layer_group.layer_normal", LAYER_KEEPS["field-value"].decode())]})
        tree = form_tree(upload)
        names = {keys["T"] for keys in tree.values() if "T" in keys}
        self.assertEqual(names, {"layer_group", "layer_normal"}, "字段树上的字段名")
        listed = indirect_refs(tree["acroform"]["Fields"])
        self.assertEqual([tree[xref]["T"] for xref in listed], ["layer_group"], "表单字典的 /Fields 里只剩 layer_group")
        self.assertEqual([tree[xref]["T"] for xref in indirect_refs(tree[listed[0]]["Kids"])], ["layer_normal"],
                         "layer_group 的 /Kids 里只剩正常的那个字段")
        for xref, keys in tree.items():
            self.assertNotIn("OC", keys, (xref, keys))
        for _, _, keys, _ in upload_annotations(upload):
            self.assertNotIn("OC", keys, sorted(keys))
        for name in ("layer-off-field-value", "layer-off-field-own-value", "layer-off-parent-name"):
            self.assertEqual(object_hits(upload, {name: LAYER_LEAKS[name]}), [], name)

    # ── 签名域的签名值 ────────────────────────────────────────────────────────────

    SIGNATURE_LEAKS = ("signature-signer", "signature-time", "signature-reason", "signature-location", "signature-contact",
                       "signature-token", "signature-stream-value", "signature-seed-value")

    def test_the_signature_value_of_a_signature_field_is_not_carried(self):
        # 签名域的 /V 是签名字典——签署人、签署时间、原因、地点、联系方式、证书与厂商扩展，页面上一样都看不到；签章图样
        # 在 /AP 里。字段自己的 /FT 是 /Sig、或沿 /Parent 继承到的 /FT 是 /Sig，签名值都换成空的签名字典；签名域的
        # 上级字段上的签名值同样换掉。签名流是压缩着存的，按解压后的内容查
        source = annotated_pdf()
        untreated = plain_rebuild(source, (0, 0))
        self.assertEqual(sorted(object_hits(untreated, {name: UPLOAD_LEAKS[name] for name in self.SIGNATURE_LEAKS})),
                         sorted(self.SIGNATURE_LEAKS), "布置自证：不处理的话，签名值都在上传件里（解压后）")
        upload = self.build(source, (0, 0))
        self.assertEqual(object_hits(upload, {name: UPLOAD_LEAKS[name] for name in self.SIGNATURE_LEAKS}), [])
        widgets = {widget.field_name: widget for widget in self.open(upload)[0].widgets()}
        text = widgets["group.leaf1"]
        self.assertEqual((text.field_type_string, text.field_value), ("Text", "FORM-VALUE-KEEP"), "同页普通文本字段的填写值仍在")
        for name in ("sig_own", "sig_group.sig_inherited"):
            self.assertEqual((widgets[name].field_type_string, widgets[name].field_value), ("Signature", ""), f"{name}：还是签名域，签名值没了")
        tree = form_tree(upload)
        self.assertEqual(form_values(upload), ["FORM-VALUE-KEEP"], "字段树上的填写值只剩那个文本字段的")
        signatures = [keys["V"] for xref, keys in tree.items()
                      if xref != "acroform" and "V" in keys and keys["V"] != FIELD_VALUES[0]]
        self.assertEqual(len(signatures), 3, "两个签名域与签名域的上级字段：三处签名值都换成了空签名字典")
        for value in signatures:
            self.assertTrue(is_empty_signature(value), value)
        self.assertEqual(object_hits(upload, {"seal": UPLOAD_KEEPS["seal-appearance"]}), ["seal"], "签章图样（外观流）还在")
        with self.open(upload) as doc:
            for rect in SIGNATURE_RECTS:
                self.assertEqual(doc[0].get_text(clip=rect).strip(), "SEAL-AP-KEEP", "MuPDF 在签名域的位置上画的还是签章图样")

    def test_signature_fields_without_a_signature_value_are_left_alone(self):
        # 没有签名值的签名域（未签名：/V 没有，或显式为 null）不动——MuPDF 给它画的是自己的占位样子，换成空签名字典
        # 反倒会让它改画外观流，与源文档不一样。/V 写成字典、流以外的（畸形的，页面上不显示）置 null
        rect = pymupdf.Rect(72, 200, 400, 240)
        leftover = "(LEFTOVER-VALUE)"
        cases = (("没有 /V", None, "null"), ("/V 显式为 null", "null", "null"), ("/V 是个字符串", leftover, "null"),
                 ("/V 是个间接引用，指的不是字典", "indirect", "null"))
        for label, value, expected in cases:
            with self.subTest(value=label):
                doc = pymupdf.open()
                widget = _add_text_widget(doc.new_page(), "unsigned", "AP-TEXT", rect)
                text_source = doc.xref_object(widget, compressed=True)
                assert "/V(AP-TEXT)" in text_source, "布置自证：加进来的文本字段带着这个填写值"
                doc.update_object(widget, text_source.replace("/V(AP-TEXT)", ""))  # 成了一个没有 /V 的签名域
                doc.xref_set_key(widget, "FT", "/Sig")
                if value == "indirect":
                    target = doc.get_new_xref()
                    doc.update_object(target, leftover)
                    value = f"{target} 0 R"
                if value is not None:
                    doc.xref_set_key(widget, "V", value)
                source = doc.tobytes()
                doc.close()
                upload = self.build(source, (0, 0))
                xref = self.of_subtype(upload, "Widget")[0][3]
                self.assertEqual(self.open(upload).xref_get_key(xref, "V")[0], expected)
                self.assertNotIn(b"LEFTOVER-VALUE", upload, "签名域上那个不是签名值的填写值不带")
                with self.open(plain_rebuild(source, (0, 0))) as before, self.open(upload) as after:
                    self.assertEqual(after[0].get_text(clip=rect), before[0].get_text(clip=rect), "与不处理的重建画得一样")

    UNREADABLE_TYPES = ((True, "unloadable"), (True, "undefined"), (False, "unloadable"), (False, "undefined"))

    def test_indirect_field_types_that_can_be_read_are_treated_like_direct_ones(self):
        # /FT 写成间接引用、所指对象读得出来：与直接写 /Sig 一样，签名值换掉（这一条钉的是不误伤）
        for own_type in (True, False):
            with self.subTest(own_type=own_type):
                source = signature_type_pdf(own_type, "readable")
                self.assertEqual(sorted(object_hits(source, UNREADABLE_TYPE_LEAKS)), sorted(UNREADABLE_TYPE_LEAKS), "布置自证：哨兵在源 PDF 里")
                upload = self.build(source, (0, 0))
                self.assertEqual(object_hits(upload, UNREADABLE_TYPE_LEAKS), [], "签名值换掉了")
                widgets = {widget.field_name: (widget.field_type_string, widget.field_value) for widget in self.open(upload)[0].widgets()}
                self.assertEqual(widgets, {"sig" if own_type else "group.sig": ("Signature", ""), "text": ("Text", "TEXT-VALUE-KEEP")})

    def test_signature_value_is_never_uploaded_when_the_field_type_cannot_be_read(self):
        # /FT 写成间接引用、所指对象却读不出来：类型读不出来，就不知道 /V 是不是签名值——处理抛错、不出字节（调用方把
        # 整份文档交本机引擎）。自己带的 /FT、上级字段的 /FT；所指对象读不出来、从未定义，各一种
        for own_type, state in self.UNREADABLE_TYPES:
            with self.subTest(own_type=own_type, state=state), quiet_mupdf():
                source = signature_type_pdf(own_type, state)
                xref = [xref for _, subtype, keys, xref in upload_annotations(source) if subtype == "Widget" and keys.get("T") == "sig"][0]
                with self.open(source) as doc:  # 布置自证：/FT 所指的对象读不出类型来
                    holder = xref if own_type else int(doc.xref_get_key(xref, "Parent")[1].split()[0])
                    target = int(doc.xref_get_key(holder, "FT")[1].split()[0])
                    try:
                        resolved = doc.xref_object(target, compressed=True).strip()
                    except Exception:
                        resolved = None
                    self.assertNotEqual(resolved, "/Sig")
                self.assertEqual(sorted(object_hits(plain_rebuild(source, (0, 0)), UNREADABLE_TYPE_LEAKS)), sorted(UNREADABLE_TYPE_LEAKS),
                                 "布置自证：不处理的话，签名值在上传件里")
                with self.assertRaises(Exception) as raised:
                    self.build(source, (0, 0))
                self.assertNotIsInstance(raised.exception, AssertionError, "抛的不能是夹具自己的断言")

    def test_a_field_type_object_that_cannot_be_read_raises_even_without_a_signature_value(self):
        # /FT 所指的对象打不开：与这条减法路径上别的读不出来的对象一样上抛，不看 /V 是什么——要读的那个地方本身就是坏的
        for own_type, state in self.UNREADABLE_TYPES:
            with self.subTest(own_type=own_type, state=state), quiet_mupdf():
                source = signature_type_pdf(own_type, state, signature_value=False)
                self.assertEqual(object_hits(plain_rebuild(source, (0, 0)), {"value": b"SEAL-AP-KEEP"}), ["value"],
                                 "布置自证：这个字段带着的是普通的填写值")
                with self.assertRaises(Exception) as raised:
                    self.build(source, (0, 0))
                self.assertNotIsInstance(raised.exception, AssertionError, "抛的不能是夹具自己的断言")

    UNTYPED_SIGNATURES = ("absent", "null-object", "not-a-name", "stream", "inherited")

    def test_signature_value_on_a_field_whose_type_is_not_a_name_is_never_uploaded(self):
        # 「读不出类型」不止「所指对象打不开」一种：没有 /FT、/FT 所指是个空对象、/FT 所指不是名字——字段却带着签名字典或
        # 签名流，同样无从判断是不是签名值，同样抛错。/V 可以沿 /Parent 继承：没有类型的上级字段带着签名字典、它的子字段
        # 是 /Sig，也算
        token = {"token": UNREADABLE_TYPE_LEAKS["unreadable-type-token"]}
        for case in self.UNTYPED_SIGNATURES:
            with self.subTest(case=case), quiet_mupdf():
                source = untyped_signature_pdf(case)
                self.assertEqual(object_hits(source, token), ["token"], "布置自证：哨兵在源 PDF 里")
                self.assertEqual(object_hits(plain_rebuild(source, (0, 0)), token), ["token"], "布置自证：不处理的话，签名值在上传件里")
                with self.assertRaises(Exception) as raised:
                    self.build(source, (0, 0))
                self.assertNotIsInstance(raised.exception, AssertionError, "抛的不能是夹具自己的断言")

    def test_fields_without_a_readable_type_are_uploaded_when_they_carry_no_signature_value(self):
        # 不误伤：没有 /FT 的字段带着字符串填写值（不是签名字典、签名流）照常处理、照常带——带着签名值而无从判断时才抛
        for inherited in (False, True):
            with self.subTest(inherited=inherited):
                doc = pymupdf.open()
                field = _add_text_widget(doc.new_page(), "untyped", "UNTYPED-VALUE-KEEP", pymupdf.Rect(72, 100, 300, 140))
                doc.xref_set_key(field, "FT", "null")
                if inherited:  # 没有 /FT 的上级字段带着一个字符串填写值
                    group = doc.get_new_xref()
                    doc.update_object(group, "<< /T (group) /V (PARENT-VALUE-NOT-A-SIGNATURE)>>")
                    doc.xref_set_key(group, "Kids", f"[{field} 0 R]")
                    doc.xref_set_key(field, "Parent", f"{group} 0 R")
                    doc.xref_set_key(doc.pdf_catalog(), "AcroForm/Fields", f"[{group} 0 R]")
                source = doc.tobytes()
                doc.close()
                upload = self.build(source, (0, 0))
                values = [keys.get("V", "") for keys in form_tree(upload).values()]
                self.assertTrue(any("UNTYPED-VALUE-KEEP" in value for value in values), values)
                self.assertEqual(any("PARENT-VALUE-NOT-A-SIGNATURE" in value for value in values), inherited, values)

    def test_removing_the_signature_value_does_not_make_mupdf_draw_its_own_placeholder(self):
        # 签名值不能置 null：MuPDF 见签名域没有签名值，会丢开它自己的外观流、另生成一个只写着 SIGN 的——签章图样就从
        # 页面上消失了。换成空的签名字典之后，签名域那一块位置上逐像素与源 PDF 相同
        source = annotated_pdf()
        upload = self.build(source, (0, 0))
        with self.open(source) as before, self.open(upload) as after:
            for rect in SIGNATURE_RECTS:
                old, new = before[0].get_pixmap(dpi=72, clip=rect), after[0].get_pixmap(dpi=72, clip=rect)
                self.assertEqual((new.width, new.height), (old.width, old.height))
                self.assertEqual(new.samples, old.samples, f"{rect}：签名域那一块的像素变了")

    def test_seed_values_and_default_values_are_not_carried_from_any_field(self):
        # /SV（种子值字典：建议值、原因…）与 /DV（缺省值，不是显示中的值）对所有留下的字段与它们的上级字段都置 null
        names = ("field-seed-value", "field-default-value", "parent-default-value", "signature-seed-value")
        source = annotated_pdf()
        self.assertEqual(sorted(object_hits(plain_rebuild(source, (0, 0)), {name: UPLOAD_LEAKS[name] for name in names})), sorted(names),
                         "布置自证：不处理的话，种子值与缺省值都在上传件里")
        upload = self.build(source, (0, 0))
        self.assertEqual(object_hits(upload, {name: UPLOAD_LEAKS[name] for name in names}), [])
        for _, subtype, keys, _ in upload_annotations(upload):
            if subtype == "Widget":
                self.assertFalse({"SV", "DV"} & set(keys), sorted(keys))
        for xref, keys in form_tree(upload).items():
            self.assertFalse({"SV", "DV"} & set(keys), (xref, keys))

    def test_only_the_three_hidden_bits_decide_that_an_annotation_is_not_displayed(self):
        # 注释标志的其余位不影响屏幕上显示不显示（Print、NoZoom、NoRotate、ToggleNoView……）；隐藏标志写成间接引用也认
        doc = pymupdf.open()
        page = doc.new_page()
        xrefs = []
        for number in range(5):
            annot = page.add_freetext_annot(pymupdf.Rect(72, 100 + 40 * number, 400, 130 + 40 * number), f"TEXT-{number}", fontsize=12)
            annot.update()
            xrefs.append(annot.xref)
        for xref, flags in zip(xrefs, (0, 8, 256, 4 + 8 + 16)):
            doc.xref_set_key(xref, "F", str(flags))
        hidden = doc.get_new_xref()
        doc.update_object(hidden, "2")
        doc.xref_set_key(xrefs[4], "F", f"{hidden} 0 R")
        source = doc.tobytes()
        doc.close()

        upload = self.build(source, (0, 0))
        self.assertEqual([keys["F"] for _, _, keys, _ in upload_annotations(upload)], ["0", "8", "256", "28"], "只少了隐藏的那一条")

    # ── 假修防线、保真 ──────────────────────────────────────────────────────────

    def test_deleted_annotations_leave_no_bytes_behind(self):
        # 假修防线：注释从页面上摘掉了，它的正文与附件字节却还留在文件里（保存时不回收无主对象）——按原始字节查
        source = annotated_pdf()
        assert_source_carries_every_sentinel(self, source)
        upload = self.build(source, (0, 2))
        for name, needle in UPLOAD_LEAKS.items():
            self.assertNotIn(needle, upload, name)
        self.assertEqual(object_hits(upload, UPLOAD_LEAKS), [])
        for name, needle in UPLOAD_KEEPS.items():
            self.assertIn(needle, upload, name)

    def test_pages_read_and_look_the_same_as_a_plain_rebuild(self):
        # 识别保真：与不处理、直接重建的结果比——页数、文字层、字段名与填写值不变；整页逐像素比，不同的只有
        # 被删掉的注释原来占的那几块位置
        source = annotated_pdf(text_layer_pages=(3,))
        reference = plain_rebuild(source, (0, 2))
        upload = self.build(source, (0, 2))
        self.assertEqual(page_markers(upload), page_markers(reference))
        self.assertEqual(widgets_by_page(upload), widgets_by_page(reference))
        kept = {subtype for _, subtype, _, _ in upload_annotations(upload)}
        dropped = [(index, keys) for index, subtype, keys, _ in upload_annotations(reference) if subtype not in kept]
        self.assertTrue(dropped, "布置自证：对照里有被删掉的注释")
        before_doc, after_doc = pymupdf.open(stream=reference, filetype="pdf"), pymupdf.open(stream=upload, filetype="pdf")
        with before_doc as before, after_doc as after:
            self.assertEqual(len(after), len(before))
            for index in range(len(after)):
                page = before[index]
                # 被删注释的位置；四周留 1 点余量给边框的抗锯齿
                removed = [annotation_rect(keys, page) + (-1, -1, 1, 1)
                           for dropped_index, keys in dropped if dropped_index == index]
                old, new = before[index].get_pixmap(dpi=72), after[index].get_pixmap(dpi=72)
                self.assertEqual((new.width, new.height, new.n), (old.width, old.height, old.n))
                width, colours = new.width, new.n
                old_pixels, new_pixels = old.samples, new.samples  # .samples 每次取都整幅复制一遍，取一次存下来
                for y in range(new.height):
                    row = slice(y * width * colours, (y + 1) * width * colours)
                    if old_pixels[row] == new_pixels[row]:
                        continue
                    for x in range(width):
                        pixel = slice(x * colours, (x + 1) * colours)
                        if old_pixels[row][pixel] != new_pixels[row][pixel]:
                            point = pymupdf.Point(x + 0.5, y + 0.5)
                            self.assertTrue(any(rect.contains(point) for rect in removed),
                                            f"第 {index + 1} 页 ({x}, {y}) 这一像素变了，而它不在任何被删注释的位置上")

    def test_processed_sub_pdf_opens_reads_and_renders_without_mupdf_warnings(self):
        upload = self.build(annotated_pdf(), (0, 2))
        pymupdf.TOOLS.reset_mupdf_warnings()
        with pymupdf.open(stream=upload, filetype="pdf") as doc:
            for page in doc:
                page.get_text()
                page.get_pixmap(dpi=72)
                list(page.widgets())
                list(page.annots())
            self.assertEqual(pymupdf.TOOLS.mupdf_warnings(), "")

    def test_pages_without_annotations_are_left_as_they_are(self):
        upload = self.build(marker_pdf(3), (0, 2))
        self.assertEqual(upload_annotations(upload), [])
        self.assertEqual(form_tree(upload), {})
        self.assertEqual(page_markers(upload), ["MARK-0", "MARK-1", "MARK-2"])

    def test_building_twice_from_an_already_built_sub_pdf_changes_nothing(self):
        # main.py 先抽一份子 PDF、客户端再对它分份重建：同一份内容过两遍处理，结果不变
        def shape(data):
            return ([(index, subtype, sorted(keys)) for index, subtype, keys, _ in upload_annotations(data)],
                    form_values(data), widgets_by_page(data), page_markers(data))

        first = self.build(annotated_pdf(text_layer_pages=(3,)), (0, 1))
        second = self.build(first, (0, 1))
        self.assertEqual(shape(second), shape(first))
        self.assertEqual(object_hits(second, UPLOAD_LEAKS), [])

    # ── 处理失败 ────────────────────────────────────────────────────────────────

    def test_failure_during_the_treatment_raises_instead_of_returning_bytes(self):
        # 处理过程中任何一步抛错都原样上抛：未处理的内容不得发出去（上层把整份文档交本机引擎）
        source = annotated_pdf()
        with patch.object(pymupdf.Document, "xref_set_key", side_effect=RuntimeError("改写对象失败")):
            with self.assertRaises(RuntimeError):
                self.build(source, (0, 0))

    # ── 源文档不被改动 ──────────────────────────────────────────────────────────

    @staticmethod
    def build_from(doc, *ranges) -> bytes:
        """在调用方给定的、还开着的源文档上构建——main._sub_pdf 与分份 _split_doc 就是这样用的。"""
        return online_ocr.build_upload_pdf(doc, ranges)

    def test_each_later_build_from_the_same_source_document_keeps_its_fields(self):
        # PyMuPDF 1.28.2 的 insert_pdf 在源文档表单字典是间接对象时，会把它的 Fields 清空——同一份源文档第二次重建起
        # 就找不到表单字段。分份时第 2 份起、main._sub_pdf 对同一份文档的第二次调用起都会丢字段
        source = annotated_pdf()
        fields = widgets_by_page(source)
        doc = pymupdf.open(stream=source, filetype="pdf")
        try:
            again = [self.build_from(doc, (index, index)) for index in range(3)]
        finally:
            doc.close()
        for index, data in enumerate(again):
            with self.subTest(build=f"同一份源文档的第 {index + 1} 次构建"):
                reference = self.build(source, (index, index))  # 新开一份源文档再构建
                self.assertEqual(widgets_by_page(data), {1: fields[index + 1]}, "字段名与填写值与源文档一致")
                self.assertEqual(field_appearances(data), field_appearances(reference), "外观与「新开一份源文档再构建」一致")

    def test_every_range_of_one_build_keeps_its_own_fields(self):
        # 一次构建里有多段：第 2 段起也是对同一份源文档的又一次 insert_pdf
        source = annotated_pdf()
        upload = self.build(source, (0, 0), (1, 1), (2, 2))

        def leaves(data):
            # 多段拼在一份里时 PyMuPDF 会给后几段里重名的上级字段改名（group → "group [79]"），叶子字段名不变
            return [(name.split(".")[-1], value) for entries in widgets_by_page(data).values() for name, value in entries]

        self.assertEqual(leaves(upload), leaves(source))

    def test_the_source_document_is_left_as_it_was(self):
        # 调用前后逐对象一致：insert_pdf 会顺手改掉源文档的表单字典与被追加页上的注释（去 /P、/Popup），都原样写回
        source = annotated_pdf()
        fields = [entry for entries in widgets_by_page(source).values() for entry in entries]
        doc = pymupdf.open(stream=source, filetype="pdf")
        try:
            before = object_sources(doc)
            self.build_from(doc, (0, 0), (2, 2))
            self.build_from(doc, (1, 1))
            self.assertEqual(object_sources(doc), before)
            self.assertEqual([pair for page in doc for pair in field_pairs(shown_widgets(page))], fields)
        finally:
            doc.close()

    def test_a_failed_append_still_leaves_the_source_document_as_it_was(self):
        source = annotated_pdf()
        original = pymupdf.Document.insert_pdf
        doc = pymupdf.open(stream=source, filetype="pdf")
        before = object_sources(doc)

        def append_then_fail(target, docsrc, *args, **kwargs):
            original(target, docsrc, *args, **kwargs)
            raise RuntimeError("追加之后出错")

        try:
            with patch.object(pymupdf.Document, "insert_pdf", append_then_fail), self.assertRaises(RuntimeError):
                self.build_from(doc, (0, 0))
            self.assertEqual(object_sources(doc), before)
        finally:
            doc.close()


# ── 上传用子 PDF 的图片流：夹具与辅助 ────────────────────────────────────────────

# image_pdf 各页嵌图的位置：页面上方放得下的一块（与样图同为 4:3）；第 3、4 页的第二张放在它下面
IMAGE_RECT = pymupdf.Rect(72, 72, 360, 288)
IMAGE_RECT_BELOW = pymupdf.Rect(72, 320, 360, 536)


def image_xrefs(doc) -> list:
    """文档里每个 /Subtype /Image 流对象的对象号，升序。先判是不是流、再读 Subtype（同实现的扫描顺序；写成间接引用的解一层）。
    只读对象，不加载页面。"""
    xrefs = []
    for xref in range(1, doc.xref_length()):
        if not doc.xref_is_stream(xref):
            continue
        kind, subtype = doc.xref_get_key(xref, "Subtype")
        if kind == "xref":  # 写成间接引用的解一层
            subtype = doc.xref_object(int(subtype.split()[0]), compressed=True).strip()
        if subtype == "/Image":
            xrefs.append(xref)
    return xrefs


def inflate(data: bytes) -> bytes:
    """Flate 解开：只认 zlib 头，与实现一致（不带 zlib 头的流实现不替它解，见 test_a_flate_wrapping_without_a_zlib_header_raises）。"""
    return zlib.decompress(data)


def image_streams(pdf_bytes: bytes) -> list:
    """文档里每个图片对象的编码字节，按对象号升序——JPEG、JPEG 2000 是它们自己的字节：图片编码是第一道的就是流的原始字节，
    前面还套着一道 Flate 的先把 Flate 解掉（xref_get_key 读数组值，名字之间没有空格，按斜杠取各道）。"""
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        streams = []
        for xref in image_xrefs(doc):
            raw = doc.xref_stream_raw(xref)
            names = re.findall(r"/([^\s/\[\]()<>]+)", doc.xref_get_key(xref, "Filter")[1])
            if names[:1] in (["FlateDecode"], ["Fl"]):
                raw = inflate(raw)
            streams.append(raw)
        return streams
    finally:
        doc.close()


def image_pixels(pdf_bytes: bytes) -> list:
    """文档里每个图片对象经对象号解出来的像素：(宽, 高, 分量数, 像素字节)，按对象号升序。只读对象，不加载页面。
    经对象号取像素 MuPDF 不往标准输出报错（从图片字节取会，见 decoded_by_mupdf）。"""
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        return [(pixmap.width, pixmap.height, pixmap.n, pixmap.samples)
                for pixmap in (pymupdf.Pixmap(doc, xref) for xref in image_xrefs(doc))]
    finally:
        doc.close()


def image_stream_hits(pdf_bytes: bytes, needles: dict) -> list:
    """逐条图片流的编码字节里找哨兵，返回命中的名字。"""
    streams = image_streams(pdf_bytes)
    return [name for name, needle in needles.items() if any(needle in stream for stream in streams)]


def content_stream(document) -> int:
    """第 1 页最后一段内容流的对象号：页面的 /Contents 是一个引用，或一组引用（insert_image 往后追加一段），取最后一个。"""
    value = document.xref_get_key(document.page_xref(0), "Contents")[1]
    return int(re.findall(r"(\d+)\s+0\s+R", value)[-1])


def without_file_id(data: bytes) -> bytes:
    """去掉尾部的文件标识 /ID [第一段 第二段]：MuPDF 每次保存都另生成一串（时间与随机数），两次保存的差别只在它。
    每一段是一个十六进制串 <…> 或一个字面串 (…)，字面串里可能带反斜杠转义——两种写法都认。"""
    element = rb"(?:<[0-9A-Fa-f\s]*>|\((?:\\.|[^\\()])*\))"
    return re.sub(rb"/ID\s*\[\s*" + element + rb"\s*" + element + rb"\s*\]", b"/ID[]", data)


@contextlib.contextmanager
def pixmap_probe():
    """把 pymupdf.Pixmap 换成「记下每次调用、照常构造」的子类，交出记调用的列表——数实现经模块属性解码了几次、解的是哪个
    对象（每次调用记下传进去的参数）。

    不用 patch.object(pymupdf, "Pixmap", wraps=pymupdf.Pixmap)：PyMuPDF 的 Pixmap.__init__ 解析参数时拿模块里的名字 Pixmap
    做 isinstance，模块属性换成 MagicMock 之后，真的构造函数还没开始解码就先抛 TypeError。换成真子类，构造照常。
    让构造失败的故障注入不在这里：那一处直接 patch.object(…, side_effect=…)，不落到真的构造函数上。"""
    calls = []
    real = pymupdf.Pixmap

    class Spying(real):
        def __init__(self, *args, **kwargs):
            calls.append(args)
            super().__init__(*args, **kwargs)

    with patch.object(pymupdf, "Pixmap", Spying):
        yield calls


def image_pdf() -> bytes:
    """四页、各嵌图的源 PDF。第 1 页：一张带哨兵的 JPEG（tagged_jpeg），裸 DCT；第 2 页：渐进式的带哨兵 JPEG，外面套一道 Flate
    （/Filter 是数组 [/FlateDecode/DCTDecode]、/DecodeParms 是数组 [null << /ColorTransform 1 >>]）；第 3 页：一张干净的 JPEG
    与一张 PNG（进 PDF 后是没有 /Filter 的原始采样）——两张都没有可去掉的；第 4 页：一张顶层带哨兵的 JP2（jp2_tagged），另有
    一张嵌在 Form XObject 里的 CMYK 带哨兵 JPEG（内页 insert_image、外页 show_pdf_page：图片是文档里独立的 /Subtype /Image
    对象，只是页面经 Form 引用它）。少见结构两张——渐进式的 JPEG、带容器的 JP2。"""
    doc = pymupdf.open()
    png = io.BytesIO()
    sample_image().save(png, format="PNG")
    inner = pymupdf.open()  # 外页第 4 页经 Form 引用的那一页
    inner_page = inner.new_page(width=288, height=216)
    with quiet_mupdf():  # 夹具的 ICC 段是假的，MuPDF 从字节加载这几张图时会往标准输出报一行错、照常解码
        # 取出来的 Page 对象在下一次取页之后就失效（PyMuPDF 的既有行为）：每一页取出来随手用完
        doc.new_page().insert_image(IMAGE_RECT, stream=tagged_jpeg())
        doc.new_page().insert_image(IMAGE_RECT, stream=tagged_jpeg(progressive=True))
        page = doc.new_page()
        page.insert_image(IMAGE_RECT, stream=jpeg_of(sample_image()))
        page.insert_image(IMAGE_RECT_BELOW, stream=png.getvalue())
        page = doc.new_page()
        page.insert_image(IMAGE_RECT, stream=jp2_tagged())
        inner_page.insert_image(inner_page.rect, stream=tagged_jpeg(mode="CMYK"))
        page.show_pdf_page(IMAGE_RECT_BELOW, inner, 0)
    inner.close()
    wrapped = doc[1].get_images(full=True)[0][0]  # 第 2 页那张改成 Flate 包装
    doc.update_stream(wrapped, zlib.compress(doc.xref_stream_raw(wrapped)), compress=False)
    doc.xref_set_key(wrapped, "Filter", "[/FlateDecode/DCTDecode]")
    doc.xref_set_key(wrapped, "DecodeParms", "[null << /ColorTransform 1 >>]")
    data = doc.tobytes()
    doc.close()
    return data


def image_with(stream: bytes, filters: str, decode_parms=None) -> bytes:
    """一页 PDF，放一张 tagged_jpeg()，然后把图片流的内容换成 stream、/Filter 写成 filters；decode_parms 给了才写 /DecodeParms。"""
    doc = pymupdf.open()
    with quiet_mupdf():
        doc.new_page().insert_image(IMAGE_RECT, stream=tagged_jpeg())
    xref = image_xrefs(doc)[0]
    doc.update_stream(xref, stream, compress=False)
    doc.xref_set_key(xref, "Filter", filters)
    if decode_parms is not None:
        doc.xref_set_key(xref, "DecodeParms", decode_parms)
    data = doc.tobytes()
    doc.close()
    return data


def dangling_pdf() -> bytes:
    """一页，放一张带哨兵的 JPEG；页面的 XObject 资源里另有一项 Dangling 指向一个空对象（号在、对象不在）。真实文档里常有
    指向空对象的引用，insert_pdf 把它原样搬进子 PDF——扫对象号时读它的键会抛错，而它不是流、不带任何字节。"""
    doc = pymupdf.open()
    page = doc.new_page()
    with quiet_mupdf():
        page.insert_image(IMAGE_RECT, stream=tagged_jpeg())
    empty = doc.get_new_xref()
    doc.update_object(empty, "null")
    # 带间接对象的路径 xref_set_key 会抛「path to … has indirects」：先看 Resources、XObject 各自是内联的还是间接对象
    holder = page.xref
    kind, value = doc.xref_get_key(holder, "Resources")
    if kind == "xref":
        holder = int(value.split()[0])
    kind, value = doc.xref_get_key(holder, "XObject")
    if kind == "xref":  # XObject 字典自己是间接对象：设在它上面
        holder, path = int(value.split()[0]), "Dangling"
    else:
        path = "XObject/Dangling"
    doc.xref_set_key(holder, path, f"{empty} 0 R")
    data = doc.tobytes()
    doc.close()
    return data


class UploadImageStreamTest(unittest.TestCase):
    """build_upload_pdf 用在图片流上：上传用子 PDF 里每张 JPEG、JPEG 2000 图片流里的附属信息都去掉，画面不变；读不出、
    核对不过就抛错。直接调它把各条路走全；端点实际收到什么，test_main 经整条 /ocr 另有线上级用例。"""

    def build(self, source: bytes, *ranges) -> bytes:
        doc = pymupdf.open(stream=source, filetype="pdf")
        try:
            return online_ocr.build_upload_pdf(doc, ranges)
        finally:
            doc.close()

    @staticmethod
    def build_from(doc, *ranges) -> bytes:
        """在调用方给定的、还开着的源文档上构建。"""
        return online_ocr.build_upload_pdf(doc, ranges)

    @staticmethod
    def open(data):
        return pymupdf.open(stream=data, filetype="pdf")

    @staticmethod
    def the_image(doc, index: int) -> int:
        """第 index 页上那张图的对象号——这一页只有一张图时用。"""
        entries = doc[index].get_images(full=True)
        assert len(entries) == 1, f"夹具：第 {index + 1} 页应当只有一张图，实际 {len(entries)} 张"
        return entries[0][0]

    def the_stream(self, data: bytes) -> bytes:
        """一页一张图的 PDF 里那张图的编码字节。"""
        streams = image_streams(data)
        self.assertEqual(len(streams), 1)
        return streams[0]

    def decode_parms(self, data: bytes) -> tuple:
        """一页一张图的 PDF 里那张图的 /DecodeParms：(种类, 去掉空白的源码)。MuPDF 给的字典源码里空格时有时无（实测：
        数组里嵌着的读出来是 <</ColorTransform 1>>，改写后直接写在流上的读出来是 <</ColorTransform1>>），去掉空白再比。"""
        with self.open(data) as doc:
            kind, value = doc.xref_get_key(self.the_image(doc, 0), "DecodeParms")
        return kind, re.sub(r"\s+", "", value)

    @staticmethod
    def page_streams(doc, index: int) -> list:
        """第 index 页上各张图的编码字节，按页上资源字典的顺序（图片编码前面套着 Flate 的已解开）。"""
        streams = []
        for entry in doc[index].get_images(full=True):
            raw = doc.xref_stream_raw(entry[0])
            if re.search(r"/Fl(?:ateDecode)?(?:\b|/)", doc.xref_get_key(entry[0], "Filter")[1]):
                raw = inflate(raw)
            streams.append(raw)
        return streams

    def rewrapped(self, decode_parms: str) -> bytes:
        """image_pdf 第 2 页那张（Flate 包装）的变体：/DecodeParms 换成 decode_parms。"""
        doc = self.open(image_pdf())
        xref = self.the_image(doc, 1)
        doc.update_stream(xref, doc.xref_stream_raw(xref), compress=False)
        doc.xref_set_key(xref, "Filter", "[/FlateDecode/DCTDecode]")
        doc.xref_set_key(xref, "DecodeParms", decode_parms)
        data = doc.tobytes()
        doc.close()
        return data

    @contextlib.contextmanager
    def raises_image_error(self, message: str):
        """断言接下来抛的 ValueError：消息含 message，并以「（对象号 数字）」结尾——图片流处理各步的错都带对象号。
        包装层不认识的那种消息后面还带着 /Filter 源码，不在这里。交出捕获到的异常，要看它的 __cause__ 时用。"""
        with self.assertRaises(ValueError) as raised:
            yield raised
        self.assertIn(message, str(raised.exception))
        self.assertRegex(str(raised.exception), r"（对象号 \d+）$")

    # ── 改写了什么 ──────────────────────────────────────────────────────────────

    def test_upload_images_carry_no_sentinels_keep_what_decoding_needs_and_their_pixels(self):
        source = image_pdf()
        # 布置自证：六个哨兵都在源文档的图片流里，解码显色要用的两个段也在
        self.assertEqual(sorted(image_stream_hits(source, IMAGE_LEAKS)), sorted(IMAGE_LEAKS))
        for name, needle in IMAGE_KEEPS.items():
            self.assertIn(needle, b"".join(image_streams(source)), f"源里没有 {name}")

        upload = self.build(source, (0, 3))

        self.assertEqual(image_stream_hits(upload, IMAGE_LEAKS), [], "逐条图片流看编码字节：哨兵一个不在")
        self.assertEqual(len(image_streams(upload)), 6, "六张图都在")
        self.assertEqual(sorted(image_pixels(upload)), sorted(image_pixels(source)), "改写前后每张图的像素逐字节相同")
        with self.open(upload) as doc:
            self.assertEqual([len(self.page_streams(doc, index)) for index in range(4)], [1, 1, 2, 2], "六张图都在、各在原来的页上")
            through_form = [entry for entry in doc[3].get_images(full=True) if entry[9] != 0]  # 末位是引用它的 Form 的对象号
            self.assertEqual(len(through_form), 1)
            tagged = [self.page_streams(doc, 0)[0], self.page_streams(doc, 1)[0], doc.xref_stream_raw(through_form[0][0])]
        for stream in tagged:
            self.assertIn(IMAGE_KEEPS["image-icc"], stream, "带哨兵的三张 JPEG：ICC 段要留下")
        self.assertIn(IMAGE_KEEPS["image-jfif"], tagged[0], "第 1 页那张（RGB 基线）的 JFIF 段要留下")

    def test_a_flate_wrapped_jpeg_becomes_plain_dct_with_its_own_decode_parms(self):
        source = image_pdf()
        with self.open(source) as doc:
            xref = self.the_image(doc, 1)
            self.assertEqual(doc.xref_get_key(xref, "Filter"), ("array", "[/FlateDecode/DCTDecode]"), "布置自证：源里套着 Flate")
            self.assertEqual(doc.xref_get_key(xref, "DecodeParms"), ("array", "[null<</ColorTransform 1>>]"), "布置自证：两道编码各一项")

        upload = self.build(source, (1, 1))

        with self.open(upload) as doc:
            self.assertEqual(len(doc[0].get_images(full=True)), 1, "这一页只有这一张")
            self.assertEqual(doc.xref_get_key(self.the_image(doc, 0), "Filter"), ("name", "/DCTDecode"), "包装层去掉，只剩图片编码")
        self.assertEqual(self.decode_parms(upload), ("dict", "<</ColorTransform1>>"), "只剩图片编码自己的那一项")
        stream = self.the_stream(upload)
        self.assertEqual([name for name, needle in IMAGE_LEAKS.items() if needle in stream], [])
        self.assertTrue(stream.endswith(JPEG_EOI))
        self.assertEqual(image_pixels(upload), image_pixels(source)[1:2], "像素不变")

        # 数组的其它写法，写回去的都只剩图片编码自己的那一项：最后一项是 null 就不写；最后一项的字典里再嵌一层、
        # 字符串里带着 >>（源码是 (a>>) 接字典的结尾 >>）、带着转义的括号也切得开
        for written, expected in (("[null null]", ("null", "null")),
                                  ("[null << /ColorTransform 1 /Note (a>>) >>]", ("dict", "<</ColorTransform1/Note(a>>)>>")),
                                  ("[null << /ColorTransform 1 /Note (a\\)b>>) >>]", ("dict", "<</ColorTransform1/Note(a\\)b>>)>>")),
                                  ("[null << /Predictor 12 /Decode << /K -1 >> /Columns 3 >>]", ("dict", "<</Predictor12/Decode<</K-1>>/Columns3>>"))):
            with self.subTest(decode_parms=written):
                self.assertEqual(self.decode_parms(self.build(self.rewrapped(written), (1, 1))), expected)

    def test_a_flate_wrapping_without_a_zlib_header_raises(self):
        # 不带 zlib 头的 Flate 流不合规范，MuPDF 自己解不开（zlib error: incorrect header check），那张图在源文档里解出来是
        # 一片空白。这里不替它解：解开了、去掉包装层，上传件里这张图就变成能解的，画面与源文档里不一样——它是常见结构、
        # 不核对像素，拦不住。包装层只认 zlib 头，解不开就抛错，整份文档落本机
        deflater = zlib.compressobj(wbits=-15)
        wrapped = deflater.compress(tagged_jpeg()) + deflater.flush()
        with self.assertRaises(zlib.error):
            zlib.decompress(wrapped)  # 布置自证：它没有 zlib 头
        source = image_with(wrapped, "[/FlateDecode/DCTDecode]")
        with quiet_mupdf():  # MuPDF 解这条流时往标准输出报两行错（zlib 的、jpeg 的）
            pixels = image_pixels(source)
        self.assertEqual({sample for sample in pixels[0][3]}, {0}, "布置自证：MuPDF 解不开这条流，这张图在源文档里是一片空白")
        with self.raises_image_error(online_ocr._UPLOAD_IMAGE_UNREADABLE) as raised:
            self.build(source, (0, 0))
        self.assertIsInstance(raised.exception.__cause__, zlib.error, "是包装层解不开，不是别的原因")

    def test_a_zlib_wrapped_image_without_decode_parms_is_unwrapped_and_stays_without_it(self):
        # 带 zlib 头的包装、没有 /DecodeParms：去掉包装层之后也不写 /DecodeParms（不多出一个 /DecodeParms null）
        upload = self.build(image_with(zlib.compress(tagged_jpeg()), "[/FlateDecode/DCTDecode]"), (0, 0))
        self.assertEqual(image_stream_hits(upload, IMAGE_LEAKS), [])
        with self.open(upload) as doc:
            self.assertEqual(doc.xref_get_key(self.the_image(doc, 0), "Filter"), ("name", "/DCTDecode"))
            self.assertNotIn("DecodeParms", doc.xref_object(self.the_image(doc, 0), compressed=True),
                             "套着 Flate 时没有 /DecodeParms：去掉包装层之后也不写")
        self.assertEqual(image_pixels(upload), image_pixels(image_with(tagged_jpeg(), "/DCTDecode")), "解出来就是这张图")

    def test_an_image_whose_bytes_would_not_change_is_left_alone(self):
        # 纯函数给出的新字节与原来的相同：不写回、不计数、不核对。这里让它连「少见结构」都报，看的是「字节没变」这一个条件
        plain = tagged_jpeg()
        source = image_with(plain, "/DCTDecode")
        with patch.object(online_ocr, "_strip_jpeg_metadata", return_value=(plain, True)) as strip, \
                pixmap_probe() as decodes, self.assertNoLogs("online_ocr", level="INFO"):
            upload = self.build(source, (0, 0))
            with self.open(upload) as doc:
                self.assertEqual(online_ocr._strip_image_stream_metadata(doc), 0, "不计数")
                self.assertEqual(doc.xref_get_key(self.the_image(doc, 0), "Filter"), ("name", "/DCTDecode"))
        self.assertEqual(strip.call_count, 2, "布置自证：两次构建里这张图都走到了纯函数")
        self.assertEqual(decodes, [], "字节不会变：不核对")
        self.assertEqual(self.the_stream(upload), plain, "流原样")

    def test_decode_parms_that_cannot_be_matched_to_the_image_codec_raise(self):
        # 图片编码前面还有一道 Flate 时，/DecodeParms 得是数组才对得上哪一项是图片编码的：配一个字典、一个别的值，或者数组
        # 的最后一项不是字典也不是 null（整数、间接引用）——都对不上，不猜
        for written in ("<< /ColorTransform 1 >>", "42", "[null 42]", "[null 7 0 R]"):
            with self.subTest(decode_parms=written):
                with self.raises_image_error(online_ocr._UPLOAD_IMAGE_UNREADABLE):
                    self.build(self.rewrapped(written), (1, 1))

    def test_clean_and_non_jpeg_images_are_left_byte_identical(self):
        source = image_pdf()

        def page_three(data):
            """第 3 页两张图各自的 (/Filter 的种类与源码, 编码字节)，按字节排序——页上资源字典的次序不拿来比。"""
            with self.open(data) as doc:
                return sorted(((doc.xref_get_key(entry[0], "Filter"), doc.xref_stream_raw(entry[0]))
                               for entry in doc[2].get_images(full=True)), key=lambda item: item[1])

        before = page_three(source)
        self.assertEqual(sorted(kind for (kind, _), _ in before), ["name", "null"], "布置自证：一张 JPEG、一张没有 /Filter 的原始采样")
        self.assertIn(IMAGE_KEEPS["image-jfif"], before[1][1], "布置自证：那张 JPEG 是干净的（没有可去掉的）")
        self.assertEqual(page_three(self.build(source, (0, 3))), before, "编码字节与 /Filter 一个字节不变")

    def test_an_image_inside_a_form_xobject_is_treated_too(self):
        source = image_pdf()
        with self.open(source) as doc:
            through_form = [entry for entry in doc[3].get_images(full=True) if entry[9] != 0]
            self.assertEqual(len(through_form), 1, "布置自证：第 4 页有一张图是经 Form 引用的")
            self.assertIn(IMAGE_LEAKS["image-exif"], doc.xref_stream_raw(through_form[0][0]), "布置自证：它带着哨兵")

        upload = self.build(source, (0, 3))

        with self.open(upload) as doc:
            cmyk = [xref for xref in image_xrefs(doc) if pymupdf.Pixmap(doc, xref).n == 4]
            self.assertEqual(len(cmyk), 1, "分量数 4（CMYK）的只有 Form 里那张")
            self.assertIn(cmyk[0], [entry[0] for entry in doc[3].get_images(full=True)], "上传件里页面仍引用着这张图")
            stream = doc.xref_stream_raw(cmyk[0])
        self.assertEqual([name for name, needle in IMAGE_LEAKS.items() if needle in stream], [])
        self.assertTrue(stream.endswith(JPEG_EOI))
        self.assertIn(b"Adobe", stream, "CMYK 的 Adobe 段要留下")

    def test_one_log_line_counts_what_was_rewritten(self):
        source = image_pdf()
        with self.assertLogs("online_ocr", level="INFO") as logs:
            upload = self.build(source, (0, 3))
        self.assertEqual(len(logs.output), 1, "一次构建只打一行")
        self.assertIn("[online-ocr] upload images stripped jpeg=3 jp2=1 verified=2", logs.output[0])
        self.assertEqual(image_stream_hits(upload, IMAGE_LEAKS), [], "日志说的四张：带哨兵的都不在了")
        with self.open(source) as doc:
            self.assertEqual(online_ocr._strip_image_stream_metadata(doc), 4, "返回改写了几张")
        with self.assertNoLogs("online_ocr", level="INFO"):
            self.build(source, (2, 2))  # 第 3 页两张图都没有可改写的

    # ── 常见结构不核对，少见结构核对像素 ──────────────────────────────────────────

    def test_common_rewrites_are_not_decoded_and_uncommon_ones_are_verified(self):
        # 少见结构两张（渐进式的 JPEG、带容器的 JP2）：各在改写前后解一次，共 4 次；常见结构的四张改写后不解码
        source = image_pdf()
        with pixmap_probe() as decodes:
            upload = self.build(source, (0, 3))
        self.assertEqual(sorted(Counter(xref for _, xref in decodes).values()), [2, 2], "两张各解两次")
        self.assertEqual(image_stream_hits(upload, IMAGE_LEAKS), [], "常见结构的那几张也改写了")
        with pixmap_probe() as decodes:
            self.build(source, (0, 0), (2, 2))  # 第 1、3 页：只有常见结构
        self.assertEqual(decodes, [], "常见结构的不解码")

    def test_an_image_whose_pixels_change_is_never_uploaded(self):
        other = jpeg_of(sample_image().transpose(Image.FLIP_LEFT_RIGHT))  # 同尺寸、画面左右翻转
        with patch.object(online_ocr, "_strip_jpeg_metadata", return_value=(other, True)):
            with self.raises_image_error(online_ocr._UPLOAD_IMAGE_CHANGED):
                self.build(image_pdf(), (0, 0))

    def test_an_image_that_cannot_be_decoded_for_verification_raises(self):
        # 取像素的两步各自出错：读图片头（解码之前按它判大小）、真正解码。读图片头出错按「解不了」处理——不跳过这一步
        # 直接去解码：读不出尺寸的大图，解码正是要防的那一步
        with patch.object(pymupdf.Document, "extract_image", side_effect=RuntimeError("读不出图片头")), pixmap_probe() as decodes:
            with self.raises_image_error(online_ocr._UPLOAD_IMAGE_UNDECODABLE) as raised:
                self.build(image_pdf(), (1, 1))  # 渐进式：少见结构，要核对
            self.assertEqual(decodes, [], "读不出图片头就不解码")
        self.assertIsInstance(raised.exception.__cause__, RuntimeError, "原始异常挂在 __cause__ 上")
        with patch.object(pymupdf, "Pixmap", side_effect=RuntimeError("解不了")):
            with self.raises_image_error(online_ocr._UPLOAD_IMAGE_UNDECODABLE) as raised:
                self.build(image_pdf(), (1, 1))
        self.assertIsInstance(raised.exception.__cause__, RuntimeError, "原始异常挂在 __cause__ 上")

    def test_an_image_too_large_to_verify_raises(self):
        self.assertEqual(online_ocr._UPLOAD_VERIFY_MAX_BYTES, 1 << 30, "上限是 1 GiB")
        with patch.object(online_ocr, "_UPLOAD_VERIFY_MAX_BYTES", 16), pixmap_probe() as decodes:
            with self.raises_image_error(online_ocr._UPLOAD_IMAGE_TOO_LARGE):
                self.build(image_pdf(), (1, 1))  # 渐进式：少见结构，要核对；72×54×3 字节的像素，早就超了
            self.assertEqual(decodes, [], "上限在解码之前判：超限的图不解码就抛")
            upload = self.build(image_pdf(), (0, 0))  # 常见结构不核对，也就不受上限约束
            self.assertEqual(decodes, [])
        self.assertEqual(image_stream_hits(upload, IMAGE_LEAKS), [])

    def test_an_image_bigger_than_its_header_said_is_still_caught_after_decoding(self):
        # 分量数读不准不算出错：调色板色的图，图片头报的是图片自己的 1 路，解出来按基色 RGB 算是 3 路。解码之前那道上限按
        # 图片头算——能确定的最小值，放过去了；解码之后按实际的字节数再判一次
        doc = self.open(image_with(tagged_jpeg(progressive=True), "/DCTDecode"))  # 渐进式：少见结构，要核对
        try:
            xref = self.the_image(doc, 0)
            doc.xref_set_key(xref, "ColorSpace", "[/Indexed/DeviceRGB 2 <ff000000ff000000ff>]")  # 三色的调色板
            self.assertEqual(doc.extract_image(xref)["colorspace"], 1, "布置自证：图片头报 1 路")
            self.assertEqual(pymupdf.Pixmap(doc, xref).n, 3, "布置自证：解出来是 3 路")
            source = doc.tobytes()
        finally:
            doc.close()
        with pixmap_probe() as decodes:
            with patch.object(online_ocr, "_UPLOAD_VERIFY_MAX_BYTES", 72 * 54):  # 恰好是「宽 × 高 × 图片头报的 1 路」
                with self.raises_image_error(online_ocr._UPLOAD_IMAGE_TOO_LARGE):
                    self.build(source, (0, 0))
            self.assertEqual(len(decodes), 1, "解码之前那道放过去了：解了一次，才按实际的字节数判出来")
            upload = self.build(source, (0, 0))  # 上限够用：照常核对，改写前后各解一次
            self.assertEqual(len(decodes), 3)
        self.assertEqual(image_pixels(upload), image_pixels(source), "像素不变")
        self.assertEqual(image_stream_hits(upload, IMAGE_LEAKS), [])

    def test_a_truncated_image_is_rewritten_and_verified(self):
        tagged = tagged_jpeg()
        end = tagged.index(IMAGE_LEAKS["image-trailing"]) - len(JPEG_EOI)  # EOI 的起点：从这里起是 EOI 与尾巴
        self.assertTrue(tagged[end:].startswith(JPEG_EOI), "夹具：尾巴紧接在 EOI 之后")
        base = jpeg_of(sample_image())
        self.assertTrue(base.endswith(JPEG_EOI), "夹具：Pillow 存出来的 JPEG 以 EOI 结尾")
        source = image_with(tagged[:end], "/DCTDecode")

        with pixmap_probe() as decodes:
            upload = self.build(source, (0, 0))

        # 留下的是 SOI、ICC 段、扫描数据直到最后一个字节——没有 EOI；带哨兵的段、EOI 之后的尾巴都不在
        self.assertEqual(self.the_stream(upload), JPEG_SOI + jpeg_segment(JPEG_APP2, IMAGE_KEEPS["image-icc"]) + base[2:-len(JPEG_EOI)])
        self.assertEqual(len(decodes), 2, "没有 EOI 是少见结构：改写前后各解一次")

    # ── 包装层与读不出来 ────────────────────────────────────────────────────────

    def test_an_unsupported_wrapper_raises(self):
        # 图片编码前面不是「没有」也不是「只有一道 Flate」：ASCII85、两道 Flate；图片编码不是最后一道
        plain = tagged_jpeg()
        for label, source, named in (
                ("ASCII85", image_with(base64.a85encode(plain, adobe=True), "[/ASCII85Decode/DCTDecode]"), "ASCII85Decode"),
                ("两道 Flate", image_with(zlib.compress(zlib.compress(plain)), "[/FlateDecode/FlateDecode/DCTDecode]"), "FlateDecode"),
                ("图片编码不是最后一道", image_with(zlib.compress(plain), "[/DCTDecode/FlateDecode]"), "/DCTDecode/FlateDecode")):
            with self.subTest(label):
                with self.assertRaises(ValueError) as raised:
                    self.build(source, (0, 0))
                self.assertIn(online_ocr._UPLOAD_IMAGE_WRAPPER_UNSUPPORTED, str(raised.exception))
                self.assertRegex(str(raised.exception), r"（对象号 \d+，/Filter .*）$", "消息带对象号与原来的 /Filter 源码")
                self.assertIn(named, str(raised.exception))

    def test_an_image_stream_that_cannot_be_read_raises(self):
        # 流不以 SOI 开头（JPEG）、不以签名盒子或裸码流开头（JPEG 2000）：不知道该删什么，不当作「没问题」。
        # 两个纯函数抛的错原样上抛，后面带上对象号
        for label, source, message in (("JPEG", image_with(b"\x00\x01" + JPEG_EOI, "/DCTDecode"), online_ocr._UPLOAD_JPEG_UNREADABLE),
                                       ("JPEG 2000", image_with(b"\x00\x01\x02", "/JPXDecode"), online_ocr._UPLOAD_JP2_UNREADABLE)):
            with self.subTest(label):
                with self.raises_image_error(message):
                    self.build(source, (0, 0))

    def test_abbreviated_filter_names_are_recognised(self):
        # PDF 允许缩写：/DCT 是 DCTDecode、/Fl 是 FlateDecode
        upload = self.build(image_with(tagged_jpeg(), "/DCT"), (0, 0))
        self.assertEqual(image_stream_hits(upload, IMAGE_LEAKS), [])
        upload = self.build(image_with(zlib.compress(tagged_jpeg()), "[/Fl/DCT]", "[null << /ColorTransform 1 >>]"), (0, 0))
        self.assertEqual(image_stream_hits(upload, IMAGE_LEAKS), [])
        self.assertEqual(self.decode_parms(upload), ("dict", "<</ColorTransform1>>"))

    def test_subtype_filter_and_decode_parms_written_as_indirect_objects_are_read_through_them(self):
        # PDF 里这几个键可以不写在流上、写在别的对象里：各跟过去读一层。第 1 页那张的 /Subtype 与 /Filter（一个名字），
        # 第 2 页那张的 /Filter（一个数组）与 /DecodeParms（一个数组）
        doc = self.open(image_pdf())
        try:
            plain, wrapped = self.the_image(doc, 0), self.the_image(doc, 1)
            for xref, key, source in ((plain, "Subtype", "/Image"), (plain, "Filter", "/DCTDecode"),
                                      (wrapped, "Filter", "[/FlateDecode/DCTDecode]"),
                                      (wrapped, "DecodeParms", "[null << /ColorTransform 1 >>]")):
                holder = doc.get_new_xref()
                doc.update_object(holder, source)
                doc.xref_set_key(xref, key, f"{holder} 0 R")
            upload = self.build_from(doc, (0, 1))
        finally:
            doc.close()
        self.assertEqual(image_stream_hits(upload, IMAGE_LEAKS), [])
        self.assertEqual(len(image_streams(upload)), 2)
        for index in (0, 1):
            with self.open(upload) as uploaded:
                self.assertEqual(uploaded.xref_get_key(self.the_image(uploaded, index), "Filter"), ("name", "/DCTDecode"), f"第 {index + 1} 页")
        self.assertEqual(image_pixels(upload), image_pixels(image_pdf())[:2], "像素不变")

    def test_an_image_whose_filter_cannot_be_read_raises(self):
        # /Filter 读不出名字或数组：写成字符串；写成间接引用、所指是个字典；所指的对象号登记了却从未定义
        for label in ("字符串", "所指是个字典", "所指从未定义"):
            with self.subTest(label):
                doc = self.open(image_pdf())
                xref = self.the_image(doc, 0)
                if label == "字符串":
                    doc.xref_set_key(xref, "Filter", "(DCTDecode)")
                else:
                    holder = doc.get_new_xref()
                    if label == "所指是个字典":
                        doc.update_object(holder, "<< /Filter /DCTDecode >>")
                    doc.xref_set_key(xref, "Filter", f"{holder} 0 R")
                try:
                    # 「所指从未定义」那一例：MuPDF 碰到未定义的对象号会往标准输出报一行 cannot find object in xref
                    with quiet_mupdf(), self.raises_image_error(online_ocr._UPLOAD_IMAGE_UNREADABLE):
                        self.build_from(doc, (0, 0))
                finally:
                    doc.close()

    def test_a_stream_that_is_not_an_image_and_whose_filter_cannot_be_read_is_skipped(self):
        # 不是图片的流（这里是页面的内容流）、/Filter 又读不出来（写成间接引用，所指的对象号从未定义）：不深究、跳过——
        # 它是不是按图片编码存的无从知道，要拦就得拦所有 /Filter 读不出的流。那条流的字节与键原样，同一份文档里的图片照常处理
        doc = self.open(image_with(tagged_jpeg(), "/DCTDecode"))
        try:
            content = content_stream(doc)
            doc.update_stream(content, doc.xref_stream(content), compress=False)  # 内容流原样存、不压缩
            raw = doc.xref_stream_raw(content)
            self.assertEqual(doc.xref_get_key(content, "Subtype"), ("null", "null"), "布置自证：这条流不是图片")
            doc.xref_set_key(content, "Filter", f"{doc.get_new_xref()} 0 R")  # 只占号、不定义对象：指向它的引用读不出来
            keys = sorted(doc.xref_get_keys(content))
            seen = []
            original_save = online_ocr._save_for_upload

            def shape(document, xref):
                """这条流在 document 里的样子：(原始字节, /Filter 的种类, /Filter 所指读得出是名字或数组)。所指的对象号
                只占了号、没有定义：在源文档里读它得到 null，搬进子 PDF 之后读它抛错（MuPDF 对未定义的对象号就这样）——
                两种都算读不出来，照实现的判法：所指的源码既不是以 / 开头的名字，也不是以 [ 开头的数组。
                insert_pdf 搬的时候对象号会变，不看号本身"""
                kind, value = document.xref_get_key(xref, "Filter")
                try:
                    source = document.xref_object(int(value.split()[0]), compressed=True).strip()
                    readable = source.startswith(("/", "["))
                except Exception:
                    readable = False
                return document.xref_stream_raw(xref), kind, readable

            def spying_save(sub):
                seen.append(shape(sub, content_stream(sub)))
                return original_save(sub)

            with quiet_mupdf():
                self.assertEqual(shape(doc, content), (raw, "xref", False), "布置自证：/Filter 读不出来")
                with patch.object(online_ocr, "_save_for_upload", spying_save):
                    # 带回收的保存碰到「所指从未定义」的引用同样往标准输出报一行（PyMuPDF 的既有行为）
                    upload = self.build_from(doc, (0, 0))
        finally:
            doc.close()
        self.assertEqual(seen, [(raw, "xref", False)], "那条流搬进子 PDF 之后字节没变，/Filter 还是读不出来的那个引用")
        with self.open(upload) as uploaded:
            kept = content_stream(uploaded)
            self.assertEqual(uploaded.xref_stream_raw(kept), raw, "上传件里那条流的字节没变")
            self.assertEqual(sorted(uploaded.xref_get_keys(kept)), keys, "那条流的键没变")
            # 所指的对象号没定义，存盘时 MuPDF 把这个引用写成 null（PyMuPDF 的既有行为，不是实现改的）
            self.assertEqual(uploaded.xref_get_key(kept, "Filter"), ("null", "null"), "实现没动过这条流的 /Filter")
        self.assertEqual(image_stream_hits(upload, IMAGE_LEAKS), [], "同一份文档里的图片照常处理")
        self.assertEqual(image_pixels(upload), image_pixels(image_with(tagged_jpeg(), "/DCTDecode")), "图片像素不变")

    def test_a_filter_array_whose_elements_are_indirect_references_raises(self):
        # /Filter 写成「元素是间接引用的数组」（[N 0 R]，所指 /DCTDecode）：源码里提不出任何编码名，会被当作
        # 「不是 JPEG、JPEG 2000」放行——这条 JPEG 连同附属段原样进上传件。它是不是按图片编码存的无从知道，
        # 按「读不出就抛、宁落本机」抛错——与「按图片编码存却认不出是图片」那道闸（下面那条用例）互为镜像
        doc = self.open(image_with(tagged_jpeg(), "/DCTDecode"))
        try:
            xref = self.the_image(doc, 0)
            holder = doc.get_new_xref()
            doc.update_object(holder, "/DCTDecode")  # 一个裸名字对象，挂在引用上
            doc.xref_set_key(xref, "Filter", f"[{holder} 0 R]")
            source = doc.tobytes()
            kind, value = doc.xref_get_key(xref, "Filter")
            self.assertEqual(kind, "array")
            self.assertRegex(value, r"\d+\s+\d+\s+R", "布置自证：数组的元素是间接引用")
            self.assertEqual(re.findall(r"/([^\s/\[\]()<>]+)", value), [], "布置自证：源码里提不出任何编码名——这就是被放行的原因")
            self.assertEqual(sorted(image_stream_hits(source, IMAGE_LEAKS)), sorted(IMAGE_LEAKS), "布置自证：六个哨兵都在这条流里")
            with quiet_mupdf(), self.assertRaises(ValueError) as raised:
                self.build_from(doc, (0, 0))
            self.assertIn(online_ocr._UPLOAD_IMAGE_UNREADABLE, str(raised.exception))
            self.assertRegex(str(raised.exception), r"（对象号 \d+，/Filter .*）$", "消息带对象号与 /Filter 源码")
            self.assertRegex(str(raised.exception), r"\d+\s+\d+\s+R", "消息里看得到那个引用")
        finally:
            doc.close()

    def test_a_filter_array_with_an_indirect_reference_beside_a_name_raises(self):
        # 混合形态（[N 0 R /DCTDecode]，所指 /FlateDecode）：看得见一道 DCT，看不见的那道过滤必然改过字节——
        # 现状把它当「没有包装层的 DCTDecode」，靠剥离函数对非 SOI 字节抛错碰巧兜住，不是设计保证。照上面一样
        # 检出间接引用记号就抛错
        doc = self.open(image_with(tagged_jpeg(), "/DCTDecode"))
        try:
            xref = self.the_image(doc, 0)
            doc.update_stream(xref, zlib.compress(tagged_jpeg()), compress=False)  # 字节真的过了那道看不见的 Flate
            holder = doc.get_new_xref()
            doc.update_object(holder, "/FlateDecode")
            doc.xref_set_key(xref, "Filter", f"[{holder} 0 R /DCTDecode]")
            source = doc.tobytes()
            kind, value = doc.xref_get_key(xref, "Filter")
            self.assertEqual(kind, "array")
            self.assertRegex(value, r"\d+\s+\d+\s+R", "布置自证：数组的元素里有一个间接引用")
            self.assertEqual(re.findall(r"/([^\s/\[\]()<>]+)", value), ["DCTDecode"], "布置自证：看得见一道、看不见一道")
            self.assertEqual(sorted(name for name, needle in IMAGE_LEAKS.items() if needle in zlib.decompress(image_streams(source)[0])),
                             sorted(IMAGE_LEAKS), "布置自证：解开那道 Flate，六个哨兵都在")
            with quiet_mupdf(), self.assertRaises(ValueError) as raised:
                self.build_from(doc, (0, 0))
            self.assertIn(online_ocr._UPLOAD_IMAGE_UNREADABLE, str(raised.exception))
            self.assertRegex(str(raised.exception), r"（对象号 \d+，/Filter .*）$", "消息带对象号与 /Filter 源码")
            self.assertRegex(str(raised.exception), r"\d+\s+\d+\s+R", "消息里看得到那个引用")
        finally:
            doc.close()

    def test_a_jpeg_coded_stream_that_is_not_recognised_as_an_image_raises(self):
        # 一条流是 JPEG 编码，却认不出是图片：/Subtype 写成间接引用、所指的对象号登记了却从未定义（搬进子 PDF 之后这个键
        # 还在、读不出来；存盘再读就没了）；或者根本没有 /Subtype。两种情形 MuPDF 都不把它当图片，字节原样搬进子 PDF——
        # 不当作「不是图片」放过去，抛错
        for label in ("所指从未定义", "没有 /Subtype"):
            with self.subTest(label):
                doc = self.open(image_pdf())
                xref = self.the_image(doc, 0)
                if label == "所指从未定义":
                    doc.xref_set_key(xref, "Subtype", f"{doc.get_new_xref()} 0 R")
                else:
                    doc.xref_set_key(xref, "Subtype", "null")
                with quiet_mupdf():  # MuPDF 碰到未定义的对象号会往标准输出报一行 cannot find object in xref
                    try:
                        with self.raises_image_error(online_ocr._UPLOAD_STREAM_KIND_UNREADABLE):
                            self.build_from(doc, (0, 0))
                    finally:
                        doc.close()

    def test_decode_parms_stay_as_they_were_when_no_wrapper_is_removed(self):
        # 流里本来就只有图片编码一道（没有包装层要去）：改写只换流的字节，/Filter 的写法与 /DecodeParms 原样。/DecodeParms 是
        # 有用的——/ColorTransform 0 让 MuPDF 不做 YCbCr 转 RGB；而 MuPDF 只在 /Filter 是名字时才理它，写成单元素的数组就
        # 不理。所以单元素的数组也得照数组写回：收成名字，同一份 /DecodeParms 就从「不理」变成「理」，画面跟着变——这是常见
        # 结构，不核对像素，错了会直接发出去
        for label, filters, written in (("名字", "/DCTDecode", "<< /ColorTransform 0 >>"),
                                        ("名字，没有 /DecodeParms", "/DCTDecode", None),
                                        ("单元素的数组", "[/DCTDecode]", "<< /ColorTransform 0 >>"),
                                        ("单元素的数组，/DecodeParms 也是数组", "[/DCTDecode]", "[<< /ColorTransform 0 >>]")):
            with self.subTest(label):
                source = image_with(tagged_jpeg(), filters, written)
                upload = self.build(source, (0, 0))
                self.assertEqual(image_stream_hits(upload, IMAGE_LEAKS), [])
                with self.open(source) as before, self.open(upload) as after:
                    for key in ("Filter", "DecodeParms"):
                        self.assertEqual(after.xref_get_key(self.the_image(after, 0), key),
                                         before.xref_get_key(self.the_image(before, 0), key), f"{key} 原样")
                    # 原来没有 /DecodeParms 就不写——不多出一个 /DecodeParms null
                    self.assertEqual("DecodeParms" in after.xref_object(self.the_image(after, 0), compressed=True),
                                     "DecodeParms" in before.xref_object(self.the_image(before, 0), compressed=True))
                self.assertEqual(image_pixels(upload), image_pixels(source), "像素不变")

    def test_a_flate_wrapped_baseline_jpeg_keeps_its_own_decode_parms(self):
        # 套着 Flate 的常见结构（基线 JPEG）：去掉包装层后 /DecodeParms 收成图片编码自己的那一项，解码照旧。拿 /ColorTransform 0
        # 试——这一项丢了或张冠李戴，MuPDF 做 YCbCr 转 RGB 与否就变了，像素跟着变；常见结构不核对像素，错了会直接发出去。
        # 哪一项是图片编码的按位置数（MuPDF 就这么配）：数组项数与编码道数对不上的畸形写法，短了就是没有、长了多出来的不看
        for written, expected in (("[null << /ColorTransform 0 >>]", ("dict", "<</ColorTransform0>>")),
                                  ("[null null]", ("null", "null")),
                                  ("[<< /ColorTransform 0 >>]", ("null", "null")),
                                  ("[null << /ColorTransform 0 >> null]", ("dict", "<</ColorTransform0>>"))):
            with self.subTest(decode_parms=written):
                source = image_with(zlib.compress(tagged_jpeg()), "[/FlateDecode/DCTDecode]", written)
                upload = self.build(source, (0, 0))
                self.assertEqual(image_stream_hits(upload, IMAGE_LEAKS), [])
                self.assertEqual(self.decode_parms(upload), expected)
                self.assertEqual(image_pixels(upload), image_pixels(source), "像素不变")

    def test_a_dangling_object_copied_from_the_source_does_not_stop_the_upload(self):
        holes = []
        original_save = online_ocr._save_for_upload

        def spying_save(sub):
            for xref in range(1, sub.xref_length()):
                if not sub.xref_is_stream(xref):
                    try:
                        sub.xref_get_key(xref, "Subtype")
                    except Exception:
                        holes.append(xref)
            return original_save(sub)

        with patch.object(online_ocr, "_save_for_upload", spying_save), quiet_mupdf():
            # 子 PDF 里留着空号，带回收的保存碰到它会往标准输出报一行 cannot find object in xref（PyMuPDF 的既有行为）
            upload = self.build(dangling_pdf(), (0, 0))
        self.assertTrue(holes, "布置自证：子 PDF 里有「号在、对象不在」的空号")
        self.assertEqual(image_stream_hits(upload, IMAGE_LEAKS), [])
        self.assertEqual(len(image_streams(upload)), 1)

    # ── 源文档不被改动 ──────────────────────────────────────────────────────────

    def test_the_source_document_is_left_as_it_was_including_image_streams(self):
        doc = self.open(image_pdf())
        try:
            sources = object_sources(doc)
            streams = {xref: doc.xref_stream_raw(xref) for xref in image_xrefs(doc)}
            self.assertEqual(len(streams), 6, "布置自证：源文档里有六张图")
            first = self.build_from(doc, (0, 3))
            second = self.build_from(doc, (0, 3))
            self.assertEqual(object_sources(doc), sources, "调用前后逐对象一致")
            self.assertEqual({xref: doc.xref_stream_raw(xref) for xref in image_xrefs(doc)}, streams, "图片流的原始字节不变")
            self.assertEqual(without_file_id(second), without_file_id(first), "两次构建的结果除文件标识外逐字节相同")
        finally:
            doc.close()

    # ── 线上级用例用的夹具 ──────────────────────────────────────────────────────

    def test_the_image_in_annotated_pdf_is_not_covered_by_any_annotation(self):
        # 布置自证：annotated_pdf 第 1 页右下角放图的那块地方没有别的注释——图在源页面上是完整看得见的
        with self.open(annotated_pdf()) as doc:
            page = doc[0]
            covering = [("Widget", widget.rect) for widget in page.widgets() if widget.rect.intersects(PAGE_IMAGE_RECT)]
            covering += [(annot.type[1], annot.rect) for annot in page.annots() if annot.rect.intersects(PAGE_IMAGE_RECT)]
            self.assertEqual(covering, [])
            images = page.get_images(full=True)
            self.assertEqual(len(images), 1, "第 1 页有这一张图")
            self.assertIn(IMAGE_KEEPS["image-jfif"], doc.xref_stream_raw(images[0][0]), "夹具：它是一张带 JFIF 段的 JPEG")


if __name__ == "__main__":
    unittest.main()
