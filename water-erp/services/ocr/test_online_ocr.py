import asyncio
import logging
import os
import re
import sys
import time
import unittest
from pathlib import Path
from typing import get_args
from unittest.mock import patch

import httpx
import pymupdf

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
    """默认路由：按上传子 PDF 的真实页数回成功响应。"""
    return ok_response(page_count(multipart_parts(request)["file"][2]), name)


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


async def run_remediate(endpoint: FakeEndpoint, page_no: int = 7, text=None, page_pdf: bytes = None, **client_kwargs):
    """对一页文字 PDF（或指定 page_pdf）跑补救链；返回 (结果, client)。client 与调用同一事件循环。"""
    client = make_client(endpoint, **client_kwargs)
    try:
        return await remediate_length_page(client, marker_pdf(1) if page_pdf is None else page_pdf, page_no, text=text), client
    finally:
        await client.aclose()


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

    def test_trim_is_last_resort_when_both_resends_fail(self):
        endpoint = FakeEndpoint({"page-0007.pdf": reply_page("…", "length"),
                                 "page-0007.png": reply_page("", "length")})
        result, _ = asyncio.run(run_remediate(endpoint, page_no=7, text=self.PREFIX + REPEAT_LOOP * 3))
        self.assertEqual(result, {"page": 7, "text": self.PREFIX, "finish_reason": "stop",
                                  "remediation": "trim", "incomplete": True})
        self.assertEqual(endpoint.names(), ["page-0007.pdf", "page-0007.png"], "两次重发都发过了才轮到删废字")

    def test_no_loop_text_is_trim_fallback_as_is_when_resends_fail(self):
        text = "第一条 为了规范招标投标活动。第二条 本法适用于中华人民共和国境内的招标投标活动。第三条 任何单位和个人不得违法限制或者排斥本地区、本系统以外的法人参加投标。"
        endpoint = FakeEndpoint({"page-0007.pdf": reply_page("", "length"),
                                 "page-0007.png": reply_page("", "length")})
        result, _ = asyncio.run(run_remediate(endpoint, page_no=7, text=text))
        self.assertEqual(result, {"page": 7, "text": text, "finish_reason": "stop",
                                  "remediation": "trim", "incomplete": True})

    def test_trim_fallback_is_empty_when_text_is_pure_loop(self):
        # 纯循环、无前缀：删废字为空——半页也没有，交本机引擎
        endpoint = FakeEndpoint({"page-0007.pdf": reply_page("", "length"),
                                 "page-0007.png": reply_page("", "length")})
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
                                 "page-0007.png": reply_page("", "length")})
        with self.assertLogs("online_ocr", level="WARNING") as logs:
            result, client = asyncio.run(run_remediate(endpoint, page_no=7))
        self.assertIsNone(result)
        self.assertEqual(endpoint.names(), ["page-0007.pdf", "page-0007.png"])
        self.assertEqual(client.state.level, "full")
        self.assertTrue(any("all steps failed" in line and "page=7" in line for line in logs.output), logs.output)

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
                                     "page-0007.png": reply(429, text="busy")})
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
        endpoint = FakeEndpoint({"page-0007.pdf": reply_json(body), "page-0007.png": reply_json(body)})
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


if __name__ == "__main__":
    unittest.main()
