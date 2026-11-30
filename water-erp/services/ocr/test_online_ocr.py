import asyncio
import os
import re
import sys
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
import pymupdf

sys.path.insert(0, str(Path(__file__).parent))

from online_ocr import (  # noqa: E402
    DEFAULT_DEGRADED_CONCURRENCY,
    DEFAULT_FULL_CONCURRENCY,
    DEFAULT_RECOVER_MS,
    DegradeState,
    OnlineOcrClient,
    split_shards,
)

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

    def test_try_recover_is_a_stub_for_now(self):
        # 冷却期满 + 在飞清零也不升档：升档判定（含退回重计时、连续失败翻倍）由 Task 2 实现
        state = DegradeState(recover_ms=1000)
        state.record_failure("unavailable", now=10.0)
        self.assertFalse(state.try_recover(10.0 + 10_000))
        self.assertEqual(state.level, "degraded")
        self.assertIsNone(state.last_recover_at)
        state.record_failure("unavailable", now=20.0)
        self.assertFalse(state.try_recover(20.0 + 10_000))
        self.assertEqual(state.level, "local")
        self.assertIsNone(state.last_recover_at)
        self.assertIs(DegradeState().try_recover(0.0), False)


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

    def test_demotion_to_local_mid_batch_keeps_inflight_and_skips_queued(self):
        async def scenario():
            go = asyncio.Event()

            async def hold(request, name):
                await go.wait()
                return await ok_from_upload(request, name)

            endpoint = FakeEndpoint({"shard-0000-0000.pdf": reply(500, text="boom"),
                                     "shard-0001-0001.pdf": hold})
            client = make_client(endpoint, concurrency=2, degraded_concurrency=2, shard_max_pages=1)
            client.state.record_failure("unavailable")  # 预置 degraded（上限 2）：第 0、1 份同时在飞，第 2 份排队
            try:
                task = asyncio.create_task(client.recognize_pdf(marker_pdf(3)))
                await wait_until(lambda: client.state.level == "local")  # 第 0 份 500 → degraded → local
                await asyncio.sleep(0.01)
                self.assertEqual(endpoint.names(), ["shard-0000-0000.pdf", "shard-0001-0001.pdf"])
                self.assertEqual(client.state.inflight, 1)
                go.set()
                result = await task
            finally:
                await client.aclose()
            return endpoint, client, result

        endpoint, client, result = asyncio.run(scenario())
        self.assertEqual(endpoint.names(), ["shard-0000-0000.pdf", "shard-0001-0001.pdf"], "第 2 份不得发出")
        self.assertEqual([p["page"] for p in result.pages], [1], "降档时在飞的第 1 份不打断、结果保留")
        self.assertEqual(failed_ranges(result), [(0, 0, "unavailable"), (2, 2, "unavailable")])
        self.assertIn("500", result.failed[0]["detail"])
        self.assertIn("local", result.failed[1]["detail"])
        self.assertEqual(client.state.inflight, 0)

    def test_demotion_to_degraded_applies_to_shards_not_yet_started(self):
        async def scenario():
            go = asyncio.Event()

            async def hold(request, name):
                await go.wait()
                return await ok_from_upload(request, name)

            endpoint = FakeEndpoint({"shard-0000-0000.pdf": reply(500, text="boom"),
                                     "shard-0001-0001.pdf": hold})
            client = make_client(endpoint, concurrency=2, degraded_concurrency=1, shard_max_pages=1)
            try:
                task = asyncio.create_task(client.recognize_pdf(marker_pdf(3)))
                await wait_until(lambda: client.state.level == "degraded")  # 第 0 份 500 → 降档（此处上限 1）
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


if __name__ == "__main__":
    unittest.main()
