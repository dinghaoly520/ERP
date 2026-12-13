import asyncio
import contextlib
import http.client
import io
import itertools
import json
import logging
import os
import re
import socket
import subprocess
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock, call, patch

import httpx
import uvicorn
from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).parent))

import pymupdf as fitz  # PyMuPDF：新导入名，同 main.py（旧名 import fitz 会打一行弃用警告）

import main
import reqlog
from main import _should_use_text_layer
from test_reqlog import messages, root_lines
from online_ocr import OnlineOcrClient, RecognizeResult
from test_online_ocr import (
    API_KEY,
    ENDPOINT,
    REGION_SUFFIXES,
    FIELD_VALUES,
    IMAGE_LEAKS,
    KEEP_PAGE,
    LAYER_KEEPS,
    LAYER_LEAKS,
    decoded_by_mupdf,
    field_pairs,
    image_pixels,
    image_stream_hits,
    layer_pdf,
    layer_rows,
    REPEAT_LOOP,
    UPLOAD_KEEPS,
    UPLOAD_LEAKS,
    FakeEndpoint,
    annotated_pdf,
    assert_source_carries_every_sentinel,
    make_client,
    marker_pdf,
    multipart_parts,
    object_hits,
    ok_from_upload,
    page_markers,
    page_response,
    quiet_mupdf,
    raises,
    reply,
    reply_json,
    reply_page,
    regions_loop,
    signature_type_pdf,
    spy_failures,
    tagged_jpeg,
    untyped_signature_pdf,
    wait_until,
    widgets_by_page,
)

# annotated_pdf 第 1 页右下角那张图的像素：从图片字节取与经对象号取到的相同（夹具每次编码出的字节相同）
PAGE1_IMAGE_PIXELS = decoded_by_mupdf(tagged_jpeg())


def setUpModule():
    # 本模块导入 main.py 时做了 logging.basicConfig(INFO)（现状，不为此改 main.py）：在线用例经 MockTransport，
    # httpx 每次请求、在线客户端与编排各自的 INFO 行都会进测试输出——测试期间压到 WARNING，模块结束后复原。
    # online_ocr 压到 ERROR：有失败的一批有一行告警（F-2），造失败的在线用例不捕获它，会进测试输出
    for name in ("httpx", "main"):
        logging.getLogger(name).setLevel(logging.WARNING)
    logging.getLogger("online_ocr").setLevel(logging.ERROR)


def tearDownModule():
    for name in ("httpx", "online_ocr", "main"):
        logging.getLogger(name).setLevel(logging.NOTSET)


class ParsePdfOpenDataLoaderTest(unittest.TestCase):
    def test_max_pages_zero_returns_page_count_without_parsing(self):
        parser = Mock()
        parser.parse_pdf_local.side_effect = AssertionError(
            "parse_pdf_local should not run for page-count-only requests"
        )

        with patch.object(main, "_pdf_page_count", return_value=12), patch.object(
            main, "get_pdf_parser", return_value=parser
        ):
            response = asyncio.run(main._parse_pdf_opendataloader(b"%PDF", 0))

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.body,
            b'{"text":"","page_count":12,"processed_pages":0,"pages":[]}',
        )
        parser.parse_pdf_local.assert_not_called()


class HealthConfigReportTest(unittest.TestCase):
    def test_health_reports_effective_config_before_warmup(self):
        payload = asyncio.run(main.health())
        for key in ("num_workers", "intra_threads", "inter_threads", "chunk_pages"):
            self.assertIn(key, payload)
            self.assertIsInstance(payload[key], int)
        self.assertEqual(payload["num_workers"], main.NUM_WORKERS)


def _strip_ansi(text: str) -> str:
    return re.sub(r"\x1b\[[0-9;]*m", "", text)


@contextlib.contextmanager
def _uvicorn_on_a_thread(app):
    """起一个真的 uvicorn（进程内线程、临时端口），产出（端口号，访问日志缓冲）。

    访问日志的 handler 是 uvicorn 配置日志时按当时的 sys.stdout 建的——构造 Config 的那一下把标准输出换成
    缓冲，访问行就都进了缓冲；uvicorn 自己的启动行走另一个 handler，压到 WARNING 不刷测试输出。
    退出时停服务，并把事件循环策略与三个 uvicorn logger 的处理器、级别还原。
    """
    out = io.StringIO()
    loggers = [logging.getLogger(name) for name in ("uvicorn", "uvicorn.error", "uvicorn.access")]
    saved = [(item, item.level, item.handlers[:], item.propagate) for item in loggers]
    policy = asyncio.get_event_loop_policy()
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(8)
    server = thread = None
    try:
        with contextlib.redirect_stdout(out):
            # loop="asyncio"：不把全局的事件循环策略换成 uvloop（生产走 auto；访问行是在协议层打的，与循环实现无关）。
            # ws="none"：本用例不起 websocket；uvicorn 起服时会导入自带的 websocket 协议模块，那个模块还在用
            # 已弃用的 websockets.legacy，一导入就打弃用提示
            config = uvicorn.Config(app, lifespan="off", loop="asyncio", ws="none")
        for name in ("uvicorn", "uvicorn.error"):
            logging.getLogger(name).setLevel(logging.WARNING)
        server = uvicorn.Server(config)
        thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
        thread.start()
        deadline = time.monotonic() + 10
        while not server.started and thread.is_alive() and time.monotonic() < deadline:
            time.sleep(0.01)
        if not server.started:
            raise RuntimeError(f"uvicorn 10 秒内没起来（线程还活着＝{thread.is_alive()}）")
        yield listener.getsockname()[1], out
    finally:
        if server is not None:
            server.should_exit = True
        stuck = False
        if thread is not None:
            thread.join(10)
            stuck = thread.is_alive()
        listener.close()
        asyncio.set_event_loop_policy(policy)
        for item, level, handlers, propagate in saved:
            for handler in item.handlers[:]:
                item.removeHandler(handler)
            for handler in handlers:
                item.addHandler(handler)
            item.setLevel(level)
            item.propagate = propagate
        if stuck:
            raise RuntimeError("uvicorn 线程 10 秒内没退出")


class AccessLogTest(unittest.TestCase):
    """uvicorn 访问日志不记成功的健康探测（生产日志被 `GET /health … 200 OK` 刷屏，2026-12-11）。

    uvicorn 打一行访问日志带的参数是五元组（客户端、方法、路径、HTTP 版本、状态码）：规则表按这个形状逐种核，
    最后一条起一个真的 uvicorn，核对实际打出来的行。
    """

    @staticmethod
    def _record(*args):
        return logging.LogRecord(
            name="uvicorn.access",
            level=logging.INFO,
            pathname=__file__,
            lineno=0,
            msg='%s - "%s %s HTTP/%s" %d',
            args=args,
            exc_info=None,
        )

    def test_import_installs_the_filter_on_the_access_logger(self):
        filters = logging.getLogger("uvicorn.access").filters
        self.assertTrue(any(isinstance(f, main._SkipSuccessfulRoutineRequests) for f in filters))

    def test_rule_drops_successful_health_probes_and_ocr_requests(self):
        probe = main._SkipSuccessfulRoutineRequests()
        cases = [  # (说明, uvicorn 打访问行带的参数, 该不该记)
            ("健康检查成功", ("127.0.0.1:47534", "GET", "/health", "1.1", 200), False),
            ("接口侧探测成功", ("172.19.0.6:55486", "GET", "/health", "1.1", 200), False),
            ("健康检查失败 500", ("127.0.0.1:47534", "GET", "/health", "1.1", 500), True),
            ("健康检查失败 503", ("127.0.0.1:47534", "GET", "/health", "1.1", 503), True),
            ("/health 回 404（路由没了）", ("127.0.0.1:47534", "GET", "/health", "1.1", 404), True),
            ("健康探测 3xx", ("127.0.0.1:1", "GET", "/health", "1.1", 307), True),
            ("识别请求成功", ("172.19.0.5:50314", "POST", "/ocr", "1.1", 200), False),
            ("识别请求成功 201", ("172.19.0.5:50314", "POST", "/ocr", "1.1", 201), False),
            ("识别请求失败 422", ("172.19.0.5:50314", "POST", "/ocr", "1.1", 422), True),
            ("识别请求失败 500", ("172.19.0.5:50314", "POST", "/ocr", "1.1", 500), True),
            ("识别请求 3xx", ("172.19.0.5:50314", "POST", "/ocr", "1.1", 307), True),
            ("/ocr 带查询串", ("172.19.0.5:1", "POST", "/ocr?x=1", "1.1", 200), True),
            ("GET /ocr", ("127.0.0.1:1", "GET", "/ocr", "1.1", 200), True),
            ("POST /health", ("127.0.0.1:1", "POST", "/health", "1.1", 200), True),
            ("路径多一段", ("127.0.0.1:1", "POST", "/ocr/x", "1.1", 200), True),
            ("别的 GET 成功", ("127.0.0.1:1", "GET", "/openapi.json", "1.1", 200), True),
            ("HEAD /health", ("127.0.0.1:1", "HEAD", "/health", "1.1", 200), True),
            ("/health 带查询串", ("127.0.0.1:1", "GET", "/health?x=1", "1.1", 200), True),
            ("路径大小写不同", ("127.0.0.1:1", "GET", "/Health", "1.1", 200), True),
            ("状态码不是整数", ("127.0.0.1:1", "GET", "/health", "1.1", "200"), True),
            ("参数不是五元组", ("something else",), True),
            ("没有参数", (), True),
        ]
        for label, args, kept in cases:
            with self.subTest(label):
                self.assertEqual(probe.filter(self._record(*args)), kept)

    def test_real_uvicorn_keeps_every_line_but_successful_probes_and_ocr_requests(self):
        app = FastAPI()
        app.state.health_status = 200
        app.state.ocr_status = 200

        @app.get("/health")
        async def health():
            status = app.state.health_status
            return JSONResponse({"status": "ok" if status == 200 else "down"}, status_code=status)

        @app.post("/ocr")
        async def ocr():
            return JSONResponse({"ok": app.state.ocr_status == 200}, status_code=app.state.ocr_status)

        with _uvicorn_on_a_thread(app) as (port, out):
            def request(method, path):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                try:
                    conn.request(method, path)
                    response = conn.getresponse()
                    response.read()
                    return response.status
                finally:
                    conn.close()

            def access_lines(quoted):
                """缓冲里带这段请求行（如 `"GET /health HTTP/1.1"`）的访问行，已去掉着色转义码。"""
                return [line for line in _strip_ansi(out.getvalue()).splitlines() if quoted in line]

            for _ in range(3):
                self.assertEqual(request("GET", "/health"), 200)
            self.assertEqual(access_lines('"GET /health HTTP/1.1"'), [], "成功的健康探测不该有访问行")

            self.assertEqual(request("POST", "/ocr"), 200)
            self.assertEqual(access_lines('"POST /ocr HTTP/1.1"'), [], "成功的识别请求不该有访问行")

            app.state.ocr_status = 422
            self.assertEqual(request("POST", "/ocr"), 422)
            lines = access_lines('"POST /ocr HTTP/1.1"')
            self.assertEqual(len(lines), 1, lines)
            self.assertTrue(lines[0].endswith("422 Unprocessable Entity"), lines[0])

            app.state.health_status = 503
            self.assertEqual(request("GET", "/health"), 503)
            lines = access_lines('"GET /health HTTP/1.1"')
            self.assertEqual([line.rsplit(" ", 3)[-3:] for line in lines], [["503", "Service", "Unavailable"]])

            self.assertEqual(request("GET", "/openapi.json"), 200)
            lines = access_lines('"GET /openapi.json HTTP/1.1"')
            self.assertEqual([line.rsplit(" ", 2)[-2:] for line in lines], [["200", "OK"]])


class FormDefaultsTest(unittest.TestCase):
    def test_env_backed_defaults_are_ints(self):
        self.assertIsInstance(main.DEFAULT_DPI, int)
        self.assertGreater(main.DEFAULT_MAX_PAGES, 0)


class TextLayerFastPathTest(unittest.TestCase):
    def test_should_use_text_layer_boundaries(self):
        self.assertFalse(_should_use_text_layer("", 100))            # 空页
        self.assertFalse(_should_use_text_layer("水印", 100))         # 短文本（水印/页眉）
        self.assertTrue(_should_use_text_layer("字" * 100, 100))      # 达阈值
        self.assertFalse(_should_use_text_layer("字" * 999, 0))       # 0=禁用快速路径

    def test_ocr_pdf_mixed_pages_split(self):
        doc = fitz.open()
        p1 = doc.new_page()  # 长文字层（分 3 行注入——insert_text 单行超页宽会截断）
        for i, y in enumerate((80, 100, 120)):
            p1.insert_text((72, y), f"P1MARKER-L{i}-" + "x" * 50)
        doc.new_page().insert_text((72, 96), "abc")                    # 短文本
        doc.new_page()                                                 # 无文字
        pdf_bytes = doc.tobytes()
        doc.close()

        calls = []

        async def fake_batch(images, detail):
            calls.append((len(images), detail))
            return ["P2-OCR", "P3-OCR"]

        with patch.object(main, "_run_ocr_batch", fake_batch):
            resp = asyncio.run(main._ocr_pdf(pdf_bytes, 150, 10))

        body = json.loads(resp.body)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][0], 2, "仅短文本页与空页进 OCR")
        pages = body["pages"]
        self.assertEqual(pages[0]["source"], "text-layer")
        self.assertIn("P1MARKER", pages[0]["text"])
        self.assertEqual(pages[1]["source"], "ocr")
        self.assertEqual(pages[1]["text"], "P2-OCR")
        self.assertEqual(pages[2]["source"], "ocr")
        self.assertEqual(pages[2]["text"], "P3-OCR")
        self.assertEqual(body["processed_pages"], 3)


class FastPathGuardsTest(unittest.TestCase):
    """评审修复：快速路径三护栏（乱码层 / CHUNK_PAGES 非法值 / 图像覆盖率）"""

    def test_garbled_layer_with_ufffd_rejected(self):
        # 消费者（knowledge document-parser）依赖 OCR 修复乱码文字层——含 U+FFFD 不得走快速路径
        self.assertFalse(_should_use_text_layer("�" * 150, 100))
        self.assertTrue(_should_use_text_layer("正常文字" * 30 + "x" * 20, 100))

    def test_chunk_pages_invalid_env_does_not_crash_import(self):
        r = subprocess.run(
            [sys.executable, "-c", "import main"],
            cwd=str(Path(__file__).parent),
            env={**os.environ, "OCR_CHUNK_PAGES": "abc"},
            capture_output=True,
        )
        self.assertEqual(r.returncode, 0, r.stderr.decode(errors="replace")[-300:])

    def _pdf_with_image(self, img_rect) -> bytes:
        doc = fitz.open()
        page = doc.new_page()
        for i, y in enumerate((90, 120, 150)):  # 密集文字层 ≥100 字符
            page.insert_text((72, y), f"TXT-L{i}-" + "y" * 30)
        pic = Image.new("RGB", (600, 400), "white")
        ImageDraw.Draw(pic).text((60, 100), "CERT-99008877", fill="black")
        pb = io.BytesIO()
        pic.save(pb, "PNG")
        page.insert_image(img_rect, stream=pb.getvalue())
        b = doc.tobytes()
        doc.close()
        return b

    def test_page_with_large_image_goes_to_ocr(self):
        pdf_bytes = self._pdf_with_image(fitz.Rect(50, 300, 450, 700))  # ~25% 页面积
        calls = []

        async def fake_batch(images, detail):
            calls.append(len(images))
            return ["OCR-MIXED"]

        with patch.object(main, "_run_ocr_batch", fake_batch):
            resp = asyncio.run(main._ocr_pdf(pdf_bytes, 150, 10))
        body = json.loads(resp.body)
        self.assertEqual(body["pages"][0]["source"], "ocr")
        self.assertEqual(body["pages"][0]["text"], "OCR-MIXED")
        self.assertEqual(calls, [1])

    def test_page_with_small_logo_keeps_fast_path(self):
        pdf_bytes = self._pdf_with_image(fitz.Rect(40, 40, 80, 80))  # ~0.5% 页面积（logo 级）
        calls = []

        async def fake_batch(images, detail):
            calls.append(len(images))
            return ["SHOULD-NOT-RUN"]

        with patch.object(main, "_run_ocr_batch", fake_batch):
            resp = asyncio.run(main._ocr_pdf(pdf_bytes, 150, 10))
        body = json.loads(resp.body)
        self.assertEqual(body["pages"][0]["source"], "text-layer")
        self.assertIn("TXT-L0", body["pages"][0]["text"])
        self.assertEqual(calls, [])


class MaxPagesDefaultGuardTest(unittest.TestCase):
    """M1：OCR_MAX_PAGES_DEFAULT=0 回落 200（0 会把所有缺省请求变空探测，语义陷阱）"""

    def test_max_pages_default_zero_falls_back_200(self):
        r = subprocess.run(
            [sys.executable, "-c", "import main; print(main.DEFAULT_MAX_PAGES)"],
            cwd=str(Path(__file__).parent),
            env={**os.environ, "OCR_MAX_PAGES_DEFAULT": "0"},
            capture_output=True,
            text=True,
        )
        self.assertEqual(r.returncode, 0, r.stderr[-300:])
        # stdout 只有这一行：`import main` 不再打 PyMuPDF 弃用警告（旧名 `import fitz` 会往 stdout 打一行，
        # 混在被断言的输出前面——2026-12-01 改用新导入名后没有）
        self.assertEqual(r.stdout.strip(), "200", r.stdout)


class BusyDetailScopeTest(unittest.TestCase):
    """M8：busy_detail 只报实际进 OCR 的页，不夸大整块范围"""

    def test_busy_detail_reports_ocr_pages_only(self):
        doc = fitz.open()
        p1 = doc.new_page()  # 文字层页（不进 OCR）
        for i, y in enumerate((80, 100, 120)):
            p1.insert_text((72, y), f"DETAIL-P1-L{i}-" + "z" * 40)
        doc.new_page().insert_text((72, 96), "abc")  # 短文本 → OCR
        doc.new_page()  # 空 → OCR
        pdf_bytes = doc.tobytes()
        doc.close()

        details = []

        async def fake_batch(images, detail):
            details.append(detail)
            return ["P2", "P3"]

        with patch.object(main, "_run_ocr_batch", fake_batch):
            asyncio.run(main._ocr_pdf(pdf_bytes, 150, 10))

        self.assertEqual(len(details), 1)
        self.assertIn("p2-3", details[0])
        self.assertNotIn("p1-3", details[0])


# ── 在线分支（Task 3）────────────────────────────────────────────────────────────
#
# 开关与密钥是 main.py 导入时读入的模块常量（.env 由 ocr_engine 在导入时载入）：需要在线的用例显式布置、结束复原，
# 不依赖用例顺序。降档 / 回落类用例走真实客户端 + FakeEndpoint——429、超时与档位迁移是被真实验证的，不 patch recognize_pdf。

# 复读循环段之前的真实前缀（循环段见 test_online_ocr.REPEAT_LOOP）。末字「宜」≠ 循环段末字「。」：
# 删废字在循环起点截断，前缀一字不丢
PREFIX = "真实前缀：本项目为智慧水务平台建设，采购人系四川省水利发展集团有限公司，现委托代理机构组织采购事宜"

# 难页（在线没救回的页）交本机多路识别那一批：一页一批五张图
HARD_PAGE_BATCH = (5, "scan.pdf p1-1(1页难页多路识别)/1")


class _Upload:
    """UploadFile 替身：/ocr 处理器只用到 filename / content_type / read()。"""

    def __init__(self, content: bytes, filename: str = "scan.pdf", content_type: str = "application/pdf"):
        self.filename = filename
        self.content_type = content_type
        self._content = content

    async def read(self) -> bytes:
        return self._content


class _LocalOcr:
    """替换 main._run_ocr_batch：记录每次调用的 (页数, detail)，调用内按页返回 {text}-0、{text}-1…
    （numbered=False 时每页原样返回 text——用来给「本机一个字也没认出」的空白结果）"""

    def __init__(self, text: str = "LOCAL", numbered: bool = True):
        self.text = text
        self.numbered = numbered
        self.calls = []

    async def __call__(self, images, detail):
        self.calls.append((len(images), detail))
        if not self.numbered:
            return [self.text] * len(images)
        return [f"{self.text}-{i}" for i in range(len(images))]


async def _forbid_local(images, detail):
    raise AssertionError("本机 OCR 不应被调用：这一用例的待识别页应全部由在线产出")


def _no_turn(_image):
    """判朝向的替身：这一页不用转。"""
    return 0


def turned(degrees):
    """判朝向的替身：恒说这一页要顺时针转这么多度才正。"""
    def decide(_image):
        return degrees
    return decide


class _ScriptedOcr:
    """替换 main._run_ocr_batch：按 detail 里的页号给这一批图的逐张文本（难页多路一批五张）；记下每次调用收到的图。"""

    def __init__(self, texts_by_page: dict):
        self.texts_by_page = texts_by_page
        self.calls = []          # (张数, detail, 这一批图)

    async def __call__(self, images, detail):
        self.calls.append((len(images), detail, images))
        return list(self.texts_by_page[int(re.search(r" p(\d+)-", detail).group(1))])

    def details(self) -> list:
        return [(count, detail) for count, detail, _images in self.calls]


class _SingleThenFive:
    """替换 main._run_ocr_batch：本机单路补识别（一批里每张一页）每张认出 single；难页多路那一次（一页一批五张）按 fives 逐张给。"""

    def __init__(self, single: str, fives: list):
        self.single = single
        self.fives = fives
        self.calls = []

    async def __call__(self, images, detail):
        self.calls.append((len(images), detail, images))
        return list(self.fives) if len(images) == 5 else [self.single] * len(images)

    def details(self) -> list:
        return [(count, detail) for count, detail, _images in self.calls]


async def _forbid_single(img):
    raise AssertionError("单页图片用例不应真的跑本机引擎")


def mixed_pdf(n: int, text_layer_pages) -> bytes:
    """n 页 PDF：text_layer_pages（1-based）是 ≥100 字符的文字层页（走快速路径），其余页只有一行短标记（进识别）。"""
    doc = fitz.open()
    for i in range(1, n + 1):
        page = doc.new_page()
        if i in text_layer_pages:
            for j, y in enumerate((80, 100, 120)):  # 分 3 行注入——单行超页宽会截断
                page.insert_text((72, y), f"LAYER-{i}-{j}-" + "x" * 40)
        else:
            page.insert_text((72, 96), f"MARK-{i - 1}")
    data = doc.tobytes()
    doc.close()
    return data


class _OnlineTestCase(unittest.TestCase):
    """在线分支用例的公共夹具。"""

    SUMMARY_KEYS = ("engine", "level", "pages", "text_layer", "online", "local", "blank", "repeat", "remediated")

    @staticmethod
    def run_async(coro):
        return asyncio.run(coro)

    @staticmethod
    async def ocr(content: bytes, **form) -> dict:
        """直接调 /ocr 处理器（文件名 scan.pdf），返回解析后的响应体。"""
        form = {"dpi": 150, "max_pages": 10, "page_range": None, "engine": "auto", **form}
        response = await main.ocr_file(file=_Upload(content), **form)
        return json.loads(response.body)

    def patch_main(self, name, value):
        patcher = patch.object(main, name, value)
        patcher.start()
        self.addCleanup(patcher.stop)

    def enable_online(self):
        self.patch_main("ONLINE_SWITCH", True)
        self.patch_main("ONLINE_API_KEY", API_KEY)
        # 引擎名也钉住：环境里 OCR_ENGINE=opendataloader 时在线不启用，全部在线用例会被静默跳过在线路径
        self.patch_main("ENGINE_NAME", "rapid")
        # 端点地址同样钉成 https 的测试端点：环境里 DEEPSEEK_OCR_URL 是 http:// 地址时在线同样不启用
        self.patch_main("ONLINE_OCR_URL", ENDPOINT)
        # 判朝向不跑真引擎（要加载模型）：缺省按「不用转」，要转的用例自己换
        self.patch_main("detect_page_rotation", _no_turn)

    def disable_online(self):
        """把环境钉在「未启用」：开关与密钥是导入时从 .env / 进程环境读入的模块常量，缺省态用例不得依赖运行环境恰好是关的。"""
        self.patch_main("ONLINE_SWITCH", False)
        self.patch_main("ONLINE_API_KEY", "")

    def install_client(self, endpoint=None, **kwargs) -> OnlineOcrClient:
        """把进程级在线单例换成带 MockTransport 的真实客户端（用例结束关闭连接池并复原）。"""
        client = make_client(endpoint if endpoint is not None else FakeEndpoint(), **kwargs)
        self.patch_main("_online_client", client)
        self.addCleanup(self.run_async, client.aclose())
        return client

    @staticmethod
    def expire_cooldown(client: OnlineOcrClient) -> None:
        """把最近一次失败的时刻拨回一个冷却窗口之前（状态机的时钟是毫秒）：模拟「冷却已满」。"""
        client.state.last_failure_at = client.state.now_ms() - client.state.effective_recover_ms() - 1

    @staticmethod
    def marks(page: dict) -> dict:
        """页上的来源标记（engine / remediation / attention），没有的不出现。"""
        return {key: page[key] for key in ("engine", "remediation", "attention") if key in page}

    def done_counts(self, logs) -> dict:
        """从 assertLogs 捕获的 main 日志里取唯一一行「识别完成｜」，解析出各计数字段。"""
        lines = [line.partition(":main:")[2] for line in logs.output if "识别完成｜" in line]
        self.assertEqual(len(lines), 1, logs.output)
        out: dict = {}
        for seg in lines[0].split("｜"):
            m = re.fullmatch(r"(?:共 (\d+) 页|第 [\d-]+ / (\d+) 页)", seg)
            if m:
                out["total"] = int(m.group(1) or m.group(2))
            for k, v in re.findall(r"(文字层|在线|本机|空白|复读补救|需对照原件) (\d+) 页", seg):
                out[k] = int(v)
            mc = re.fullmatch(r"(\d+) 字", seg)
            if mc:
                out["chars"] = int(mc.group(1))
        return out

    def summary_counts(self, logs) -> dict:
        """从 assertLogs 捕获的 main 日志里取唯一一行 [online-ocr] 汇总，解析出各计数字段，并与完成行交叉核对。"""
        summary = self.summary_line(logs)
        done = self.done_counts(logs)
        for sum_key, done_key in (
            ("online", "在线"),
            ("local", "本机"),
            ("blank", "空白"),
            ("repeat", "复读补救"),
            ("text_layer", "文字层"),
        ):
            self.assertEqual(done.get(done_key, 0), int(summary[sum_key]), (done, summary))
        return {key: summary[key] for key in self.SUMMARY_KEYS}

    def summary_line(self, logs) -> dict:
        lines = [line for line in logs.output if "[online-ocr]" in line]
        self.assertEqual(len(lines), 1, logs.output)
        return dict(part.split("=", 1) for part in lines[0].split("[online-ocr]", 1)[1].split())


class RescueDeadlineConfigTest(unittest.TestCase):
    """补救时间预算的配置：未设 = 360 秒；0 = 不限；可以是小数；非法回落默认并告警。"""

    def test_unset_is_360_seconds_and_zero_means_unlimited(self):
        self.assertEqual(main._resolve_seconds_env({}, "OCR_RESCUE_DEADLINE_S", 360), 360)
        self.assertEqual(main._resolve_seconds_env({"OCR_RESCUE_DEADLINE_S": "0"}, "OCR_RESCUE_DEADLINE_S", 360), 0)
        self.assertEqual(main._resolve_seconds_env({"OCR_RESCUE_DEADLINE_S": "720"}, "OCR_RESCUE_DEADLINE_S", 360), 720)
        self.assertEqual(main._resolve_seconds_env({"OCR_RESCUE_DEADLINE_S": " 0.5 "}, "OCR_RESCUE_DEADLINE_S", 360), 0.5)

    def test_invalid_values_fall_back_to_the_default_with_a_warning(self):
        for raw in ("", "abc", "-5"):
            with self.subTest(raw=raw), self.assertLogs("main", level="WARNING") as logs:
                self.assertEqual(main._resolve_seconds_env({"OCR_RESCUE_DEADLINE_S": raw}, "OCR_RESCUE_DEADLINE_S", 360), 360)
            self.assertEqual(len(logs.output), 1)
            self.assertIn("OCR_RESCUE_DEADLINE_S", logs.output[0])

    def test_the_default_leaves_room_for_the_local_passes_inside_the_api_batch_timeout(self):
        # 接口一批等 900 秒：预算 + 一次读超时（240 秒）之后还得留出本机五路的时间
        self.assertGreaterEqual(main.RESCUE_DEADLINE_S, 60)
        self.assertLess(main.RESCUE_DEADLINE_S + 240, 900)


class RequestLogTest(_OnlineTestCase):
    """请求级日志：开始/完成/失败行、两个新字段、本机各路径与并发请求号。"""

    def setUp(self):
        super().setUp()
        self.disable_online()
        self.local = _LocalOcr()
        self.patch_main("_run_ocr_batch", self.local)

    @staticmethod
    def lines(logs, keyword: str) -> list:
        """assertLogs 捕获的 main 行里带 keyword 的，去掉「级别:main:」前缀。"""
        return [m for line in logs.output for m in [line.partition(":main:")[2]] if keyword in m]

    def test_local_pdf_logs_a_start_line_and_a_done_line(self):
        content = marker_pdf(3)
        with self.assertLogs("main", level="INFO") as logs:
            body = self.run_async(
                self.ocr(content, source="知识库解析", doc_name="/x/采购文件.pdf", page_range="2-3")
            )
        starts = self.lines(logs, "识别开始")
        dones = self.lines(logs, "识别完成")
        self.assertEqual(
            starts,
            [
                f"识别开始｜来源 知识库解析｜来自 ?｜文件 采购文件.pdf（上传名 scan.pdf）｜"
                f"{len(content) / 1024 / 1024:.1f} MB｜指纹 {reqlog.fingerprint_of(content)}｜范围 2-3｜方式 本机（在线未启用）"
            ],
        )
        self.assertEqual(len(dones), 1)
        self.assertTrue(dones[0].startswith("识别完成｜采购文件.pdf｜第 2-3 / 3 页｜在线 0 页·本机 2 页·空白 0 页｜"))
        self.assertIn(f"{len(body['text'])} 字", dones[0])
        self.assertTrue(dones[0].endswith(" 秒"))

    def test_text_layer_only_and_blank_pages_in_the_done_line(self):
        with self.assertLogs("main", level="INFO") as logs:
            self.run_async(self.ocr(mixed_pdf(2, [1, 2])))
        dones = self.lines(logs, "识别完成")
        self.assertEqual(len(dones), 1)
        self.assertTrue(dones[0].startswith("识别完成｜scan.pdf｜共 2 页｜文字层 2 页｜"))
        self.assertEqual(self.local.calls, [])

        self.patch_main("_run_ocr_batch", _LocalOcr(text="", numbered=False))
        with self.assertLogs("main", level="INFO") as logs:
            self.run_async(self.ocr(marker_pdf(2)))
        dones = self.lines(logs, "识别完成")
        self.assertEqual(len(dones), 1)
        self.assertTrue(dones[0].startswith("识别完成｜scan.pdf｜共 2 页｜在线 0 页·本机 0 页·空白 2 页｜"))

    def test_count_only_request_logs_its_own_line(self):
        with self.assertLogs("main", level="INFO") as logs:
            self.run_async(self.ocr(marker_pdf(5), max_pages=0, source="AI 辅助评标·采购文件"))
        items = self.lines(logs, "识别")
        self.assertEqual(len(items), 2)
        self.assertTrue(items[1].startswith("识别完成｜scan.pdf｜只数页数｜共 5 页｜"))

    def test_image_request_logs_its_own_line(self):
        buf = io.BytesIO()
        Image.new("RGB", (4, 4), "white").save(buf, "PNG")
        png = buf.getvalue()

        async def fake_single(_img):
            return "签名"

        self.patch_main("_run_ocr_single", fake_single)
        with self.assertLogs("main", level="INFO") as logs:
            self.run_async(
                main.ocr_file(
                    file=_Upload(png, filename="memo-ink.png", content_type="image/png"),
                    dpi=150,
                    max_pages=10,
                    page_range=None,
                    engine="auto",
                    source="专家手写备忘识别",
                    doc_name="备忘.png",
                )
            )
        starts = self.lines(logs, "识别开始")
        dones = self.lines(logs, "识别完成")
        self.assertEqual(len(starts), 1)
        self.assertIn("文件 备忘.png（上传名 memo-ink.png）｜0.0 MB｜", starts[0])
        self.assertIn("｜范围 整份｜方式 本机（图片）", starts[0])
        self.assertEqual(len(dones), 1)
        self.assertTrue(dones[0].startswith("识别完成｜备忘.png｜图片 1 张｜本机｜2 字｜"))
        self.assertTrue(dones[0].endswith(" 秒"))

    def test_old_callers_see_unnamed_source_and_the_upload_name(self):
        with self.assertLogs("main", level="INFO") as logs:
            self.run_async(self.ocr(marker_pdf(2), max_pages=0))
        starts = self.lines(logs, "识别开始")
        self.assertEqual(len(starts), 1)
        self.assertTrue(starts[0].startswith("识别开始｜来源 未注明｜来自 ?｜文件 scan.pdf｜"))
        self.assertNotIn("（上传名", starts[0])

    def test_upload_name_is_sanitized_too(self):
        with self.assertLogs("main", level="INFO") as logs:
            self.run_async(
                main.ocr_file(
                    file=_Upload(marker_pdf(2), filename="..\\..\\etc\\evil\t.pdf"),
                    dpi=150,
                    max_pages=0,
                    page_range=None,
                    engine="auto",
                    source="",
                    doc_name="",
                )
            )
        starts = self.lines(logs, "识别开始")
        self.assertEqual(len(starts), 1)
        self.assertIn("文件 evil.pdf｜", starts[0])

    def test_lines_of_interleaved_requests_carry_their_own_number(self):
        async def run():
            entered = asyncio.Event()
            gate = asyncio.Event()

            class _Gated(_LocalOcr):
                async def __call__(self, images, detail=""):
                    logging.getLogger("online_ocr").info("inner")
                    entered.set()
                    await gate.wait()
                    return await super().__call__(images, detail)

            self.patch_main("_run_ocr_batch", _Gated())
            with patch.object(reqlog, "_counter", itertools.count(7)), root_lines("main", "online_ocr") as out:
                task_a = asyncio.create_task(self.ocr(marker_pdf(2), source="采购文件审查"))
                try:
                    await asyncio.wait_for(entered.wait(), timeout=2.0)
                except asyncio.TimeoutError:
                    if task_a.done():
                        await task_a
                    raise
                await self.ocr(marker_pdf(4), max_pages=0, source="AI 辅助评标·采购文件")
                gate.set()
                await task_a
            return [line for line in messages(out) if "识别" in line or "inner" in line]

        got = self.run_async(run())
        self.assertEqual(len(got), 5, got)
        self.assertTrue(got[0].startswith("INFO:main:[#0007] 识别开始｜来源 采购文件审查｜来自 ?｜文件 scan.pdf｜"))
        self.assertEqual(got[1], "INFO:online_ocr:[#0007] inner")
        self.assertTrue(got[2].startswith("INFO:main:[#0008] 识别开始｜来源 AI 辅助评标·采购文件｜来自 ?｜文件 scan.pdf｜"))
        self.assertTrue(got[3].startswith("INFO:main:[#0008] 识别完成｜scan.pdf｜只数页数｜共 4 页｜"))
        self.assertTrue(got[4].startswith("INFO:main:[#0007] 识别完成｜scan.pdf｜共 2 页｜在线 0 页·本机 2 页·空白 0 页｜"))

    def test_context_is_cleared_when_the_request_ends(self):
        async def run():
            with root_lines("main") as out:
                await self.ocr(marker_pdf(2), max_pages=0)
                logging.getLogger("main").info("outside")
            return messages(out), reqlog.current()

        lines, cur = self.run_async(run())
        self.assertEqual(lines[-1], "INFO:main:outside")
        self.assertIsNone(cur)

    def test_invalid_page_range_logs_a_failure_line_and_still_raises(self):
        with self.assertLogs("main", level="INFO") as logs:
            with self.assertRaises(HTTPException) as ctx:
                self.run_async(self.ocr(marker_pdf(3), page_range="5-2", source="采购文件审查", doc_name="a.pdf"))
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertEqual(
            self.lines(logs, "识别失败"),
            ["识别失败｜a.pdf｜范围 5-2｜HTTP 400｜原因 Invalid page_range for 3 pages: 5-2"],
        )
        fail_records = [r for r in logs.records if "识别失败" in r.getMessage()]
        self.assertEqual(fail_records[0].levelno, logging.WARNING)

    def test_unexpected_error_logs_an_error_line_with_traceback(self):
        self.patch_main("_ocr_pdf", AsyncMock(side_effect=RuntimeError("boom")))
        with self.assertLogs("main", level="INFO") as logs:
            with self.assertRaises(RuntimeError):
                self.run_async(self.ocr(marker_pdf(2)))
        self.assertEqual(
            [m.splitlines()[0] for m in self.lines(logs, "识别失败")],
            ["识别失败｜scan.pdf｜范围 整份｜未预期异常 RuntimeError"],
        )
        fail_records = [r for r in logs.records if "识别失败" in r.getMessage()]
        self.assertEqual(fail_records[0].levelno, logging.ERROR)
        self.assertIsNotNone(fail_records[0].exc_info)

    def test_empty_file_logs_a_failure_line_without_a_start_line(self):
        with self.assertLogs("main", level="INFO") as logs:
            with self.assertRaises(HTTPException) as ctx:
                self.run_async(self.ocr(b""))
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertEqual(
            self.lines(logs, "识别"),
            ["识别失败｜scan.pdf（空文件）｜范围 整份｜HTTP 400｜原因 Empty file"],
        )

    def test_a_cancelled_request_logs_neither_done_nor_failure(self):
        self.patch_main("_ocr_pdf", AsyncMock(side_effect=asyncio.CancelledError()))
        with self.assertLogs("main", level="INFO") as logs:
            with self.assertRaises(asyncio.CancelledError):
                self.run_async(self.ocr(marker_pdf(2)))
        items = self.lines(logs, "识别")
        self.assertEqual(len(items), 1)
        self.assertTrue(items[0].startswith("识别开始｜"))

    def test_the_new_fields_do_not_change_the_response(self):
        content = marker_pdf(3)
        a = self.run_async(self.ocr(content))
        b = self.run_async(self.ocr(content, source="采购文件审查", doc_name="采购文件.pdf"))
        self.assertEqual(a, b)

    def test_page_range_extraction_line_is_debug(self):
        with self.assertLogs("main", level="INFO") as logs:
            self.run_async(self.ocr(marker_pdf(3), page_range="1-2"))
        self.assertEqual(self.lines(logs, "Extracted pages"), [])

        with self.assertLogs("main", level="DEBUG") as logs:
            self.run_async(self.ocr(marker_pdf(3), page_range="1-2"))
        extracted = [r for r in logs.records if "Extracted pages" in r.getMessage()]
        self.assertEqual(len(extracted), 1)
        self.assertEqual(extracted[0].getMessage(), "Extracted pages 1-2 from 3 total pages")
        self.assertEqual(extracted[0].levelno, logging.DEBUG)

    def test_fingerprint_is_computed_off_the_event_loop(self):
        seen_threads = []
        real_fp = reqlog.fingerprint_of

        def spy(data: bytes) -> str:
            seen_threads.append(threading.get_ident())
            return real_fp(data)

        with patch.object(reqlog, "fingerprint_of", spy):
            self.run_async(self.ocr(marker_pdf(2), max_pages=0))
        self.assertEqual(len(seen_threads), 1)
        self.assertNotEqual(seen_threads[0], threading.main_thread().ident)

    def test_opendataloader_engine_logs_the_same_two_lines(self):
        self.patch_main("ENGINE_NAME", "opendataloader")
        fake_parser = Mock()
        fake_parser.parse_pdf_local.return_value = ("全文", [{"page": 1, "text": "全文"}])
        self.patch_main("get_pdf_parser", lambda: fake_parser)
        self.patch_main("_is_scanned", lambda _pages: False)
        self.patch_main("get_hybrid_pool", lambda: None)
        self.patch_main("_pdf_page_count", lambda _c: 1)
        with self.assertLogs("main", level="INFO") as logs:
            self.run_async(self.ocr(b"%PDF", source="采购文件审查"))
        starts = self.lines(logs, "识别开始")
        dones = self.lines(logs, "识别完成")
        self.assertEqual(len(starts), 1)
        self.assertTrue(starts[0].endswith("｜方式 本机"))
        self.assertEqual(len(dones), 1)
        self.assertTrue(dones[0].startswith("识别完成｜scan.pdf｜共 1 页｜2 字｜"))


class OnlineDefaultStateTest(_OnlineTestCase):
    """未启用 = 现状：不建在线客户端、行为与开关引入前一致，/ocr 仅多一个顶层 engine 字段。

    开关、密钥与并发是导入时从 .env / 进程环境读入的模块常量：这里一律 patch 钉死，不断言运行环境里的现值
    （dev 的 .env 按计划会打开在线开关，依赖「环境恰好是关的」的用例到时在主工作区会红）。
    """

    def setUp(self):
        self.disable_online()

    def test_off_by_default_pure_local(self):
        self.assertFalse(main._online_enabled())
        local = _LocalOcr()
        with patch.object(main, "_run_ocr_batch", local), patch.object(main, "_online_client", None), \
                patch.object(main, "_ocr_pdf", wraps=main._ocr_pdf) as local_path:
            body = self.run_async(self.ocr(marker_pdf(2)))
            self.assertIsNone(main._online_client, "未启用不建在线客户端")
        self.assertEqual(local_path.call_count, 1, "走现有本机路径 _ocr_pdf")
        self.assertEqual(local.calls, [(2, "scan.pdf p1-2(2页OCR)/2")])
        self.assertEqual(set(body), {"text", "page_count", "processed_pages", "pages", "engine"})
        self.assertEqual((body["engine"], body["processed_pages"], body["page_count"]), ("local", 2, 2))

    def test_health_reports_online_disabled_by_default(self):
        self.patch_main("ONLINE_FULL_CONCURRENCY", 12)  # 钉住配置值：不从运行环境读 OCR_ONLINE_CONCURRENCY
        with patch.object(main, "_online_client", None):
            online = self.run_async(main.health())["online"]
            self.assertIsNone(main._online_client)
        self.assertEqual(online, {"enabled": False, "level": "full", "concurrency": 12})

    def test_health_reports_configured_concurrency_while_disabled(self):
        # enabled=False 时 level/concurrency 只表示配置值（前端只看 enabled）
        self.patch_main("ONLINE_FULL_CONCURRENCY", 5)
        online = self.run_async(main.health())["online"]
        self.assertEqual(online, {"enabled": False, "level": "full", "concurrency": 5})


class OnlineBranchTest(_OnlineTestCase):
    def test_a_clean_online_request_done_line(self):
        self.enable_online()
        self.install_client(FakeEndpoint())
        self.patch_main("_run_ocr_batch", _LocalOcr())
        with self.assertLogs("main", level="INFO") as logs:
            self.run_async(self.ocr(marker_pdf(2), source="采购文件审查", doc_name="a.pdf"))
        dones = [line.partition(":main:")[2] for line in logs.output if "识别完成｜" in line]
        self.assertEqual(len(dones), 1, logs.output)
        self.assertTrue(dones[0].startswith("识别完成｜a.pdf｜共 2 页｜在线 2 页·本机 0 页·空白 0 页｜"), dones[0])
        for absent in ("复读补救", "需对照原件", "文字层"):
            self.assertNotIn(absent, dones[0])
    def setUp(self):
        self.enable_online()

    # ── 组装与页号 ────────────────────────────────────────────────────────────────

    def test_online_pages_get_engine_field(self):
        endpoint = FakeEndpoint()
        client = self.install_client(endpoint)
        calls = []

        async def fake_recognize(content, page_offset=0):
            calls.append((page_markers(content), page_offset))
            return RecognizeResult(
                pages=[{"page": 2, "text": "ON-2", "finish_reason": "stop"},
                       {"page": 3, "text": "ON-3", "finish_reason": "stop"}],
                failed=[])

        with patch.object(client, "recognize_pdf", fake_recognize):
            body = self.run_async(self.ocr(mixed_pdf(3, text_layer_pages={1})))
        self.assertEqual(calls, [(["MARK-1", "MARK-2"], 2)], "只抽待识别页；page_offset 是首页的 1-based 文档页号")
        self.assertEqual([(p["page"], p["source"]) for p in body["pages"]],
                         [(1, "text-layer"), (2, "ocr"), (3, "ocr")])
        self.assertIn("LAYER-1-0-", body["pages"][0]["text"])
        self.assertEqual([p["text"] for p in body["pages"][1:]], ["ON-2", "ON-3"])
        self.assertEqual(body["text"], "\n\n".join(p["text"] for p in body["pages"]))
        self.assertEqual((body["page_count"], body["processed_pages"], body["engine"]), (3, 3, "deepseek"))

    def test_online_pages_keep_document_page_numbers_when_ocr_pages_are_not_contiguous(self):
        # 第 1、3 页是文字层，第 2 / 4 / 5 页在线：端点回的页号是「子 PDF 内的序号 + page_offset」(2/3/4)，
        # 须经有序页表映射回文档页号 2/4/5（R-8）
        endpoint = FakeEndpoint()
        self.install_client(endpoint)
        body = self.run_async(self.ocr(mixed_pdf(5, text_layer_pages={1, 3})))
        self.assertEqual(endpoint.names(), ["shard-0002-0004.pdf"])
        self.assertEqual([p["page"] for p in body["pages"]], [1, 2, 3, 4, 5])
        self.assertEqual([p["source"] for p in body["pages"]],
                         ["text-layer", "ocr", "text-layer", "ocr", "ocr"])
        self.assertEqual([body["pages"][i]["text"] for i in (1, 3, 4)],
                         [f"shard-0002-0004.pdf#p{i}" for i in range(3)])
        self.assertEqual((body["engine"], body["processed_pages"]), ("deepseek", 5))

    def test_whole_document_online_pages_start_at_one(self):
        endpoint = FakeEndpoint()
        self.install_client(endpoint)
        body = self.run_async(self.ocr(marker_pdf(3)))
        self.assertEqual(endpoint.names(), ["shard-0001-0003.pdf"], "整本识别：page_offset=1，上传的是重建的子 PDF")
        self.assertEqual([p["page"] for p in body["pages"]], [1, 2, 3])
        self.assertEqual([p["text"] for p in body["pages"]], [f"shard-0001-0003.pdf#p{i}" for i in range(3)])
        self.assertEqual(body["engine"], "deepseek")

    def test_upload_is_always_a_rebuilt_sub_pdf_without_document_metadata_or_embedded_files(self):
        # 原文件带作者 / 标题 / 关键词元数据和一个内嵌文件（PDF 里附带的表格）；待识别页恰好是全部页——main.py
        # 这时把原字节直接交给客户端。上传的仍然只能是重建成的新 PDF：客户端分份时每份都经
        # online_ocr.build_upload_pdf 重建，文档元数据与文档级内嵌文件不随上传外发。这是一道回归闸：将来有人让
        # 客户端直接上传原字节，这条会红（把 build_upload_pdf 临时改成返回 doc.tobytes()，红在「内嵌文件不随上传
        # 外发」）。页面注释里页面上看不见的信息（批注文字、链接、页面附件、表单动作等）另由
        # OnlineUploadContentTest 钉着
        sentinels = ("SENTINEL-AUTHOR", "SENTINEL-TITLE", "SENTINEL-KEYWORDS", "SENTINEL-ATTACHMENT", "SENTINEL-EMBEDDED")
        source = fitz.open()
        for index in range(3):
            source.new_page().insert_text((72, 96), f"MARK-{index}")
        source.set_metadata({"author": sentinels[0], "title": sentinels[1], "keywords": sentinels[2]})
        source.embfile_add(f"{sentinels[3]}.xlsx", sentinels[4].encode())
        content = source.tobytes()
        source.close()

        endpoint = FakeEndpoint()
        self.install_client(endpoint)
        body = self.run_async(self.ocr(content))
        self.assertEqual((body["engine"], body["processed_pages"]), ("deepseek", 3), "布置自证：三页全部在线")
        self.assertEqual(endpoint.names(), ["shard-0001-0003.pdf"])
        uploaded = multipart_parts(endpoint.requests[0])["file"][2]
        with fitz.open(stream=uploaded, filetype="pdf") as doc:
            self.assertEqual(len(doc), 3, "页数等于待识别页数")
            self.assertEqual(doc.embfile_count(), 0, "内嵌文件不随上传外发")
            metadata = doc.metadata or {}
            self.assertEqual([key for key, value in metadata.items() if key != "format" and value], [],
                             "元数据为空（format 是 PDF 结构自带的版本号）")
        for sentinel in sentinels:
            self.assertNotIn(sentinel.encode(), uploaded, sentinel)

    def test_duplicate_page_numbers_from_endpoint_collapse_to_the_last_one(self):
        # 端点偶尔回重复 index：同页号后者覆盖前者，响应里不得有重复页号
        pages = [{"index": 0, "text": "第一条", "finish_reason": "stop"},
                 {"index": 1, "text": "第二页", "finish_reason": "stop"},
                 {"index": 0, "text": "重复的后一条", "finish_reason": "stop"}]
        self.install_client(FakeEndpoint({"shard-0001-0002.pdf": reply_json({"page_count": 2, "pages": pages})}))
        body = self.run_async(self.ocr(marker_pdf(2)))
        self.assertEqual([(p["page"], p["text"]) for p in body["pages"]], [(1, "重复的后一条"), (2, "第二页")])
        self.assertEqual((body["processed_pages"], body["engine"]), (2, "deepseek"))

    def test_count_only_response_carries_engine_local(self):
        client = self.install_client(FakeEndpoint())
        client.state.record_failure("rate_limit")  # 在线状态照常参与：只数页数不联系在线

        async def forbidden(content, page_offset=0):
            raise AssertionError("只数页数的请求不应联系在线")

        with patch.object(client, "recognize_pdf", forbidden), patch.object(main, "_run_ocr_batch", _forbid_local):
            body = self.run_async(self.ocr(marker_pdf(4), max_pages=0))
        self.assertEqual(body, {"text": "", "page_count": 4, "processed_pages": 0, "pages": [], "engine": "local"})

    def test_all_text_layer_pages_answer_without_contacting_online(self):
        # P 为空：不联系在线，直接拼响应；engine 仍是 local（没有任何在线产出）
        endpoint = FakeEndpoint()
        client = self.install_client(endpoint)
        with patch.object(main, "_run_ocr_batch", _forbid_local), \
                patch.object(client, "recognize_pdf", wraps=client.recognize_pdf) as recognize:
            body = self.run_async(self.ocr(mixed_pdf(3, text_layer_pages={1, 2, 3})))
        recognize.assert_not_called()
        self.assertEqual(endpoint.requests, [])
        self.assertEqual([p["source"] for p in body["pages"]], ["text-layer"] * 3)
        self.assertEqual((body["engine"], body["processed_pages"]), ("local", 3))

    def test_online_path_honors_max_pages_and_page_range(self):
        async def truncated():
            endpoint = FakeEndpoint()
            self.install_client(endpoint)
            with patch.object(main, "_run_ocr_batch", _forbid_local), self.assertLogs("main", level="WARNING") as logs:
                body = await self.ocr(marker_pdf(5), max_pages=2)
            return body, endpoint, logs.output

        body, endpoint, warnings = self.run_async(truncated())
        self.assertEqual([p["page"] for p in body["pages"]], [1, 2])
        self.assertEqual((body["page_count"], body["processed_pages"], body["engine"]), (5, 2, "deepseek"))
        self.assertEqual(endpoint.names(), ["shard-0001-0002.pdf"])
        self.assertEqual(len(warnings), 1)
        self.assertIn("Truncated PDF batch from 5 to 2 pages", warnings[0])

        async def ranged():
            endpoint = FakeEndpoint()
            self.install_client(endpoint)
            with patch.object(main, "_run_ocr_batch", _forbid_local):
                return await self.ocr(mixed_pdf(6, text_layer_pages={4}), page_range="3-5"), endpoint

        body, endpoint = self.run_async(ranged())
        # 第 3–5 页抽出后按新文档 1..3 编号（与 _ocr_pdf 同口径）：原第 4 页是文字层，待识别页为第 1 / 3 页。
        # 上传文件名按子 PDF 内的序号从 page_offset 起算：两页 → shard-0001-0002
        self.assertEqual(endpoint.names(), ["shard-0001-0002.pdf"])
        self.assertEqual([p["page"] for p in body["pages"]], [1, 2, 3])
        self.assertEqual([p["source"] for p in body["pages"]], ["ocr", "text-layer", "ocr"])
        self.assertIn("LAYER-4-0-", body["pages"][1]["text"])
        self.assertEqual([body["pages"][0]["text"], body["pages"][2]["text"]],
                         ["shard-0001-0002.pdf#p0", "shard-0001-0002.pdf#p1"])
        self.assertEqual((body["page_count"], body["processed_pages"]), (6, 3))

    # ── 429 降档与两次 unavailable 回落（按请求计，R-46）─────────────────────────

    def test_429_degrades_to_8_without_abandoning_the_batch(self):
        async def scenario():
            inflight_seen = []
            limited = []  # 吃 429 的份
            pauses = []

            async def rate_limited_by_arrival(request, name):
                arrival = len(endpoint.requests)  # FakeEndpoint 调路由前已把请求记入：这就是到达序号
                await wait_until(lambda: len(endpoint.requests) >= 12)  # 12 份都已在飞才放行
                inflight_seen.append(client.state.inflight)
                if arrival in (2, 4, 6, 8, 10):  # 429 出现时同批其余份仍在飞
                    limited.append(name)
                    return httpx.Response(429, text="busy")
                return await ok_from_upload(request, name)

            names = [f"shard-{i:04d}-{i:04d}.pdf" for i in range(16)]
            endpoint = FakeEndpoint({name: rate_limited_by_arrival for name in names})
            client = self.install_client(endpoint, shard_max_pages=1)

            async def fake_pause(seconds):
                pauses.append((seconds, len(endpoint.requests)))

            with patch.object(main, "_run_ocr_batch", _forbid_local), patch.object(main, "_pause", fake_pause), \
                    patch.object(client.state, "record_failure", wraps=client.state.record_failure) as record:
                body = await self.ocr(marker_pdf(16), max_pages=100)
            return body, client, record, endpoint.names(), inflight_seen, sorted(limited), pauses

        body, client, record, uploaded, inflight_seen, limited, pauses = self.run_async(scenario())

        # 12 份在飞、其中 5 份回 429
        self.assertEqual(len(limited), 5)
        self.assertEqual(max(inflight_seen), 12)
        # ① 吃 429 的那几份在第一轮结束后（16 份都已发出）等完 Retry-After（缺失 → 1 秒）被补发并成功。
        #    补发的那一份子 PDF 页号从缺页首页起算，上传文件名随之而变（shard-0004…），文本里的名字要跟着对上
        limited_pages = [int(name[6:10]) for name in limited]
        offset = limited_pages[0]
        expected = []
        for page in range(1, 17):
            if page in limited_pages:
                shard = offset + limited_pages.index(page)
                expected.append(f"shard-{shard:04d}-{shard:04d}.pdf#p0")
            else:
                expected.append(f"shard-{page:04d}-{page:04d}.pdf#p0")
        self.assertEqual(pauses, [(1.0, 16)])
        self.assertEqual(sorted(uploaded[:16]), [f"shard-{i:04d}-{i:04d}.pdf" for i in range(1, 17)], "第一轮：16 份各上传一次")
        self.assertEqual(len(uploaded[16:]), 5, "补发：只重发吃 429 的 5 份")
        self.assertEqual([p["text"] for p in body["pages"]], expected)
        # ② 只降到 degraded（生效 8），不是 local；④ 同批 5 份 429 也只记一次、不连降
        self.assertEqual((client.state.level, client.state.effective_concurrency()), ("degraded", 8))
        record.assert_called_once_with("rate_limit")
        # ③ 其余 11 份的结果全部保留，整批完整
        self.assertEqual([p["page"] for p in body["pages"]], list(range(1, 17)))
        self.assertEqual((body["engine"], body["processed_pages"]), ("deepseek", 16))

    def test_second_unavailable_failure_falls_back_and_keeps_finished_pages(self):
        async def scenario():
            endpoint = FakeEndpoint({"shard-0002-0002.pdf": raises(httpx.ConnectError("[Errno 111] Connection refused"))})
            client = self.install_client(endpoint, shard_max_pages=1)
            client.state.record_failure("unavailable")  # 预置 degraded：这一批再 unavailable 就到 local
            local = _LocalOcr()
            with patch.object(main, "_run_ocr_batch", local), self.assertLogs("main", level="DEBUG") as logs:
                body = await self.ocr(marker_pdf(3))
            return body, client, endpoint, local, logs

        body, client, endpoint, local, logs = self.run_async(scenario())
        self.assertEqual(client.state.level, "local")
        # 已识别成功的页原样保留（不重做、不重复计费）：三份各只上传一次，没有补发
        self.assertEqual(sorted(endpoint.names()),
                         ["shard-0001-0001.pdf", "shard-0002-0002.pdf", "shard-0003-0003.pdf"])
        # 只有缺失的页走本机
        self.assertEqual(local.calls, [(1, "scan.pdf p2-2(1页本机补识别)/3")])
        self.assertEqual([(p["page"], p["text"], p["source"]) for p in body["pages"]],
                         [(1, "shard-0001-0001.pdf#p0", "ocr"), (2, "LOCAL-0", "ocr"),
                          (3, "shard-0003-0003.pdf#p0", "ocr")])
        # 在线页与本机页混合的批次也是 deepseek（R-24：至少一页的最终文本来自在线）；构成由汇总行如实给出
        self.assertEqual((body["engine"], body["processed_pages"]), ("deepseek", 3))
        self.assertEqual(self.summary_counts(logs), {
            "engine": "deepseek", "level": "local", "pages": "3", "text_layer": "0",
            "online": "2", "local": "1", "blank": "0", "repeat": "0", "remediated": "-"})

    def test_batch_with_no_online_page_is_local(self):
        # R-24 的另一半：端点不可用、在线页全部失败（第一轮 + 补发一轮）后被本机重做——没有任何在线产出。
        # 降级按 R-46：一次请求内 unavailable 证据至多记一次（补发一轮不重复计）——起始 full 时这一个请求
        # 之后只到 degraded，缺页照样全部由本机补齐；第二个同样的请求再记一次才到 local
        async def scenario():
            down = raises(httpx.ConnectError("[Errno 111] Connection refused"))
            endpoint = FakeEndpoint({"shard-0001-0003.pdf": down})
            client = self.install_client(endpoint)
            local = _LocalOcr()
            with patch.object(main, "_run_ocr_batch", local), \
                    patch.object(client.state, "record_failure", wraps=client.state.record_failure) as record:
                with self.assertLogs("main", level="DEBUG") as first_logs:
                    first = await self.ocr(marker_pdf(3))
                level_after_first = client.state.level
                calls_after_first = list(local.calls)
                with self.assertLogs("main", level="DEBUG") as second_logs:
                    second = await self.ocr(marker_pdf(3))
            return (first, second, client, endpoint, local, first_logs, second_logs, level_after_first,
                    calls_after_first, record)

        (first, second, client, endpoint, local, first_logs, second_logs, level_after_first, calls_after_first,
         record) = self.run_async(scenario())
        local_pages = [(1, "LOCAL-0", "ocr"), (2, "LOCAL-1", "ocr"), (3, "LOCAL-2", "ocr")]
        # 第一个请求：第一轮与补发一轮都连不上，unavailable 只记一次——档位 full → degraded
        self.assertEqual(endpoint.names()[:2], ["shard-0001-0003.pdf"] * 2, "第一个请求：第一轮 + 补发一轮")
        self.assertEqual(level_after_first, "degraded")
        self.assertEqual(calls_after_first, [(3, "scan.pdf p1-3(3页本机补识别)/3")])
        self.assertEqual([(p["page"], p["text"], p["source"]) for p in first["pages"]], local_pages)
        self.assertEqual((first["engine"], first["processed_pages"]), ("local", 3))
        self.assertEqual(self.summary_counts(first_logs), {
            "engine": "local", "level": "degraded", "pages": "3", "text_layer": "0",
            "online": "0", "local": "3", "blank": "0", "repeat": "0", "remediated": "-"})
        # 第二个请求：又一次 unavailable 才到 local；第一轮失败后档位已 local，不再补发
        self.assertEqual(endpoint.names()[2:], ["shard-0001-0003.pdf"], "第二个请求只发第一轮")
        self.assertEqual((client.state.level, main._online_requests), ("local", 0))
        self.assertEqual(local.calls, [(3, "scan.pdf p1-3(3页本机补识别)/3")] * 2)
        self.assertEqual([(p["page"], p["text"], p["source"]) for p in second["pages"]], local_pages)
        self.assertEqual((second["engine"], second["processed_pages"]), ("local", 3))
        self.assertEqual(self.summary_counts(second_logs), {
            "engine": "local", "level": "local", "pages": "3", "text_layer": "0",
            "online": "0", "local": "3", "blank": "0", "repeat": "0", "remediated": "-"})
        record.assert_has_calls([call("unavailable")] * 2)  # 两个请求各一次；补发一轮没有多记

    def test_rate_limited_first_round_then_unavailable_resend_reaches_local_within_one_request(self):
        # R-46 的另一半：第一轮全是 429（只记 rate_limit → degraded），补发一轮才出现 unavailable——那是本请求的
        # 第一次 unavailable，照记：同一个请求之内到 local
        async def scenario():
            async def fake_pause(seconds):
                pass  # 429 后补发前要等 Retry-After：不真等

            hits = {"n": 0}

            async def rate_limited_then_down(request, name):
                # 每份一页：补发的两份文件名与第一轮相同，按调用次数区分
                hits["n"] += 1
                if hits["n"] <= 2:
                    return httpx.Response(429, text="busy")
                raise httpx.ConnectError("[Errno 111] Connection refused")

            endpoint = FakeEndpoint({name: rate_limited_then_down for name in ("shard-0001-0001.pdf", "shard-0002-0002.pdf")})
            client = self.install_client(endpoint, shard_max_pages=1)
            local = _LocalOcr()
            with patch.object(main, "_run_ocr_batch", local), patch.object(main, "_pause", fake_pause), \
                    patch.object(client.state, "record_failure", wraps=client.state.record_failure) as record:
                body = await self.ocr(marker_pdf(2))
            return body, client, endpoint, local, record

        body, client, endpoint, local, record = self.run_async(scenario())
        # 第一轮：两份都回 429；补发：同样两份，都拒连
        self.assertEqual(endpoint.names(),
                         ["shard-0001-0001.pdf", "shard-0002-0002.pdf"] * 2)
        self.assertEqual(client.state.level, "local")
        self.assertEqual(record.call_args_list, [call("rate_limit"), call("unavailable")])
        self.assertEqual(local.calls, [(2, "scan.pdf p1-2(2页本机补识别)/2")])
        self.assertEqual([(p["page"], p["text"]) for p in body["pages"]], [(1, "LOCAL-0"), (2, "LOCAL-1")])
        self.assertEqual((body["engine"], body["processed_pages"]), ("local", 2))

    # ── 档位已是 local 与升档时机（R-14）───────────────────────────────────────────

    def test_local_tier_requests_use_local_engine_without_calling_online(self):
        endpoint = FakeEndpoint()
        client = self.install_client(endpoint)
        client.state.record_failure("unavailable")
        client.state.record_failure("unavailable")
        local = _LocalOcr()
        with patch.object(main, "_run_ocr_batch", local), \
                patch.object(main, "_ocr_pdf", wraps=main._ocr_pdf) as local_path:
            started = time.monotonic()
            body = self.run_async(self.ocr(marker_pdf(2)))
            elapsed = time.monotonic() - started
        self.assertLess(elapsed, 1.0, "不等冷却——不为升档让请求挂 5 分钟")
        self.assertEqual(local_path.call_count, 1, "直接走现有本机路径")
        self.assertEqual(local.calls, [(2, "scan.pdf p1-2(2页OCR)/2")])
        self.assertEqual(endpoint.requests, [])
        self.assertEqual((body["engine"], body["processed_pages"]), ("local", 2))
        self.assertEqual((client.state.level, main._online_requests), ("local", 0))

    def test_recovery_is_attempted_before_taking_a_slot(self):
        def scenario(other_upload_in_flight: bool):
            levels_at_upload = []

            async def record_level(request, name):
                levels_at_upload.append(client.state.level)
                return await ok_from_upload(request, name)

            client = self.install_client(FakeEndpoint({"shard-0001-0002.pdf": record_level}))
            client.state.record_failure("unavailable")
            client.state.record_failure("unavailable")
            self.expire_cooldown(client)  # 冷却已满
            if other_upload_in_flight:
                client.state.inflight = 1  # 另一请求的上传仍在飞
            local = _LocalOcr()

            async def run():
                with patch.object(client.state, "try_recover", wraps=client.state.try_recover) as recover, \
                        patch.object(main, "_run_ocr_batch", local):
                    started = time.monotonic()
                    body = await self.ocr(marker_pdf(2))
                    elapsed = time.monotonic() - started
                    recover_calls = recover.call_count
                return body, elapsed, recover_calls

            return client, local, levels_at_upload, *self.run_async(run())

        # 冷却已满、在飞清零：进在线前先升档，本请求按 8 路走在线
        client, local, levels, body, _, recover_calls = scenario(other_upload_in_flight=False)
        self.assertEqual(recover_calls, 1)
        self.assertEqual(levels, ["degraded"], "升档发生在上传起步之前；一次只升一档")
        self.assertEqual((client.state.level, client.state.effective_concurrency()), ("degraded", 8))
        self.assertEqual(local.calls, [])
        self.assertEqual([p["text"] for p in body["pages"]], ["shard-0001-0002.pdf#p0", "shard-0001-0002.pdf#p1"])
        self.assertEqual(body["engine"], "deepseek")

        # 对照：另一请求的上传仍在飞 → 不升档、仍走本机、不等待
        client, local, levels, body, elapsed, recover_calls = scenario(other_upload_in_flight=True)
        self.assertEqual(recover_calls, 1)
        self.assertEqual(levels, [])
        self.assertEqual((client.state.level, client.state.last_recover_at), ("local", None))
        self.assertEqual(local.calls, [(2, "scan.pdf p1-2(2页OCR)/2")])
        self.assertEqual((body["engine"], body["processed_pages"]), ("local", 2))
        self.assertLess(elapsed, 1.0)

    def test_recovery_waits_while_another_request_is_still_remediating(self):
        async def scenario():
            remediating = asyncio.Event()
            release = asyncio.Event()

            async def hold_remediation(request, name):
                remediating.set()
                await release.wait()
                return page_response("补救重发结果", "stop")

            endpoint = FakeEndpoint({
                "shard-0001-0001.pdf": reply_page(PREFIX + REPEAT_LOOP * 3, "length"),
                "page-0001.pdf": hold_remediation,
            })
            client = self.install_client(endpoint, shard_max_pages=1)
            client.state.record_failure("unavailable")  # 预置 degraded
            local = _LocalOcr()
            with patch.object(main, "_run_ocr_batch", local):
                request_a = asyncio.create_task(self.ocr(marker_pdf(2)))
                await asyncio.wait_for(remediating.wait(), 5)
                # A：主批已回、补救未决——在线请求计数仍为 1，而在飞上传已是 0
                self.assertEqual((main._online_requests, client.state.inflight), (1, 0))
                requests_before = len(endpoint.requests)
                client.state.record_failure("unavailable")  # 另一批上报 unavailable：degraded → local
                self.expire_cooldown(client)  # 冷却已满
                with patch.object(client.state, "try_recover", wraps=client.state.try_recover) as recover:
                    body_c = await self.ocr(marker_pdf(2))
                    recover_calls = recover.call_count
                requests_from_c = len(endpoint.requests) - requests_before
                level_after_c = client.state.level
                release.set()
                body_a = await asyncio.wait_for(request_a, 5)
            return body_a, body_c, recover_calls, requests_from_c, level_after_c, local

        body_a, body_c, recover_calls, requests_from_c, level_after_c, local = self.run_async(scenario())
        self.assertEqual(recover_calls, 0, "还有请求在补救阶段：不尝试升档")
        self.assertEqual((level_after_c, requests_from_c), ("local", 0))
        self.assertEqual(local.calls, [(2, "scan.pdf p1-2(2页OCR)/2")])
        self.assertEqual(body_c["engine"], "local")
        # 补救在飞的那一个请求照常收尾：补救结果仍是在线产出
        self.assertEqual([(p["page"], p["text"]) for p in body_a["pages"]],
                         [(1, "补救重发结果"), (2, "shard-0002-0002.pdf#p0")])
        self.assertEqual(body_a["engine"], "deepseek")
        self.assertEqual(main._online_requests, 0)

    # ── 补发一轮（R-16）──────────────────────────────────────────────────────────

    def test_rate_limited_pages_are_resent_after_retry_after(self):
        cases = [({"Retry-After": "2"}, 2.0), ({}, 1.0), ({"Retry-After": "60"}, 5.0)]
        for headers, expected in cases:
            with self.subTest(headers=headers):
                async def scenario():
                    hit = {"n": 0}
                    pauses = []

                    async def rate_limited_once(request, name):
                        hit["n"] += 1
                        if hit["n"] > 1:  # 补发那一次（文件名与第一轮相同，按调用次数区分）
                            return await ok_from_upload(request, name)
                        return httpx.Response(429, headers=headers, text="busy")

                    async def fake_pause(seconds):
                        pauses.append((seconds, len(endpoint.requests)))

                    endpoint = FakeEndpoint({"shard-0001-0001.pdf": rate_limited_once})
                    client = self.install_client(endpoint, shard_max_pages=1)
                    with patch.object(main, "_run_ocr_batch", _forbid_local), patch.object(main, "_pause", fake_pause):
                        body = await self.ocr(marker_pdf(2))
                    return body, client, endpoint, pauses

                body, client, endpoint, pauses = self.run_async(scenario())
                # 补发前确有等待：等的是 Retry-After（缺失 1 秒、封顶 5 秒），且发生在第一轮全部回来之后
                self.assertEqual(pauses, [(expected, 2)])
                self.assertEqual(sorted(endpoint.names()[:2]), ["shard-0001-0001.pdf", "shard-0002-0002.pdf"])
                self.assertEqual(endpoint.names()[2:], ["shard-0001-0001.pdf"], "只补发吃 429 的那一份")
                self.assertEqual([p["text"] for p in body["pages"]],
                                 ["shard-0001-0001.pdf#p0", "shard-0002-0002.pdf#p0"])
                self.assertEqual((client.state.level, body["engine"]), ("degraded", "deepseek"))

    def test_timed_out_pages_are_not_resent_online(self):
        async def scenario():
            async def hang(request, name):
                await asyncio.sleep(5)

            endpoint = FakeEndpoint({"shard-0001-0001.pdf": hang})
            client = self.install_client(endpoint, shard_max_pages=1, timeout_s=0.05)
            local = _LocalOcr()
            pauses = []

            async def fake_pause(seconds):
                pauses.append(seconds)

            with patch.object(main, "_run_ocr_batch", local), patch.object(main, "_pause", fake_pause):
                body = await self.ocr(marker_pdf(2))
            return body, client, endpoint, local, pauses

        body, client, endpoint, local, pauses = self.run_async(scenario())
        self.assertEqual(client.state.level, "degraded", "档位仍可用——不补发不是因为档位，是因为超时")
        self.assertEqual(sorted(endpoint.names()), ["shard-0001-0001.pdf", "shard-0002-0002.pdf"], "在线只发了一轮")
        self.assertEqual(pauses, [])
        self.assertEqual(local.calls, [(1, "scan.pdf p1-1(1页本机补识别)/2")])
        self.assertEqual([(p["page"], p["text"]) for p in body["pages"]],
                         [(1, "LOCAL-0"), (2, "shard-0002-0002.pdf#p0")])
        self.assertEqual(body["engine"], "deepseek")  # 第 1 页本机、第 2 页在线：混合批次也是 deepseek（R-24）

    def test_resend_of_non_contiguous_pages_keeps_document_page_numbers(self):
        # 第 1、3 页没拿到、第 2 页保留：补发的子 PDF 只含第 1、3 页（不连续），端点回的份内序号仍要经
        # 有序页表映射回文档页号 1、3（1-based）
        async def scenario():
            short = reply_json({"page_count": 3, "pages": [
                {"index": 1, "text": "KEPT-2", "finish_reason": "stop"}]})  # 只回第 2 页
            captured = []

            async def resent(request, name):
                captured.append(page_markers(multipart_parts(request)["file"][2]))
                return await reply_json({"page_count": 2, "pages": [
                    {"index": 0, "text": "RESENT-1", "finish_reason": "stop"},
                    {"index": 1, "text": "RESENT-3", "finish_reason": "stop"}]})(request, name)

            endpoint = FakeEndpoint({"shard-0001-0003.pdf": short, "shard-0001-0002.pdf": resent})
            client = self.install_client(endpoint)
            with patch.object(main, "_run_ocr_batch", _forbid_local):
                body = await self.ocr(marker_pdf(3))
            return body, client, endpoint, captured

        body, client, endpoint, captured = self.run_async(scenario())
        self.assertEqual(endpoint.names(), ["shard-0001-0003.pdf", "shard-0001-0002.pdf"], "第一轮一份 + 补发一份")
        self.assertEqual(captured, [["MARK-0", "MARK-2"]], "补发的子 PDF 只含第 1、3 页")
        self.assertEqual([(p["page"], p["text"]) for p in body["pages"]],
                         [(1, "RESENT-1"), (2, "KEPT-2"), (3, "RESENT-3")])
        self.assertEqual((body["engine"], body["processed_pages"]), ("deepseek", 3))
        self.assertEqual(client.state.level, "full")  # 缺页不是端点不健康的证据：不降档

    def test_pages_missing_after_the_resend_too_go_to_the_local_engine(self):
        # 短份 2xx：一份发出去 1 页、只回 0 页；补发那一轮还是短份 → 缺的页落本机。缺页不计降级：档位不动
        async def scenario():
            endpoint = FakeEndpoint({"shard-0002-0002.pdf": reply_json({"page_count": 1, "pages": []})})
            client = self.install_client(endpoint, shard_max_pages=1)
            local = _LocalOcr()
            with patch.object(main, "_run_ocr_batch", local):
                body = await self.ocr(marker_pdf(2))
            return body, client, endpoint, local

        body, client, endpoint, local = self.run_async(scenario())
        self.assertEqual(endpoint.names(), ["shard-0001-0001.pdf", "shard-0002-0002.pdf", "shard-0002-0002.pdf"],
                         "第一轮两份 + 缺页那一份的补发")
        self.assertEqual(local.calls, [(1, "scan.pdf p2-2(1页本机补识别)/2")])
        self.assertEqual([(p["page"], p["text"]) for p in body["pages"]],
                         [(1, "shard-0001-0001.pdf#p0"), (2, "LOCAL-0")])
        self.assertEqual((body["engine"], body["processed_pages"]), ("deepseek", 2))  # 混合批次（R-24）
        self.assertEqual((client.state.level, client.state.last_failure_at), ("full", None))

    def test_repeat_page_returned_by_the_resend_is_removed_and_falls_back_to_local(self):
        # 补发一轮拿回的页也会复读（finish_reason=length）：同样从在线结果里摘掉——原样复读文本不得进下游；
        # 两次重发都不成（401）→ 落本机并计入 local
        async def scenario():
            async def fail_once_then_repeat(request, name):
                hit["n"] += 1
                if hit["n"] == 1:
                    return httpx.Response(500, text="boom")
                return page_response(PREFIX + REPEAT_LOOP * 3, "length")

            hit = {"n": 0}
            endpoint = FakeEndpoint({
                "shard-0002-0002.pdf": fail_once_then_repeat,
                "page-0002.pdf": reply(401, json={"error": "nope"}),
                "page-0002.png": reply(401, json={"error": "nope"}),
                **{f"page-0002-{suffix}.png": reply(401, json={"error": "nope"}) for suffix in REGION_SUFFIXES},
            })
            client = self.install_client(endpoint, shard_max_pages=1)
            local = _LocalOcr()
            with patch.object(main, "_run_ocr_batch", local), self.assertLogs("main", level="DEBUG") as logs:
                body = await self.ocr(marker_pdf(2))
            return body, client, endpoint, local, logs

        body, client, endpoint, local, logs = self.run_async(scenario())
        self.assertEqual(endpoint.names(), ["shard-0001-0001.pdf", "shard-0002-0002.pdf", "shard-0002-0002.pdf",
                                            "page-0002.pdf", "page-0002.png", "page-0002-strip-top.png",
                                            "page-0002-strip-bot.png", "page-0002-red-top.png",
                                            "page-0002-red-bot.png"],
                         "第一轮 + 补发 + 第 2 页的每一步补救重发")
        self.assertEqual([(p["page"], p["text"]) for p in body["pages"]],
                         [(1, "shard-0001-0001.pdf#p0"), (2, "LOCAL-0")])
        for forbidden in (PREFIX, REPEAT_LOOP):  # 复读页的原样文本没有进响应
            self.assertNotIn(forbidden, body["text"])
        self.assertEqual(local.calls, [(5, "scan.pdf p2-2(1页难页多路识别)/2")])
        counts = self.summary_counts(logs)
        self.assertEqual((counts["repeat"], counts["remediated"]), ("1", "local_multipass:1"))
        self.assertEqual(body["engine"], "deepseek")  # 第 1 页来自在线：混合批次（R-24）
        self.assertEqual(client.state.level, "degraded")  # 500 记一次 unavailable；补发与补救都不再记

    def test_local_fill_in_is_chunked_like_the_local_path(self):
        # 端点连不上时缺页由本机补识别，与 _ocr_pdf 同一分块口径（OCR_CHUNK_PAGES 页渲染→识别→释放），
        # 不把整本像素图一次渲染出来。第一个请求之后档位是 degraded（一次请求只记一次 unavailable，R-46）——
        # 分块与本请求的档位无关，两个档位下都成立；第二个同样的请求之后档位是 local
        async def scenario():
            down = raises(httpx.ConnectError("[Errno 111] Connection refused"))
            endpoint = FakeEndpoint({"shard-0001-0005.pdf": down})
            client = self.install_client(endpoint)
            local = _LocalOcr()
            with patch.object(main, "OCR_CHUNK_PAGES", 2), patch.object(main, "_run_ocr_batch", local):
                first = await self.ocr(marker_pdf(5))
                level_after_first = client.state.level
                calls_after_first = list(local.calls)
                second = await self.ocr(marker_pdf(5))
            return first, second, client, endpoint, local, level_after_first, calls_after_first

        first, second, client, endpoint, local, level_after_first, calls_after_first = self.run_async(scenario())
        chunks = [(2, "scan.pdf p1-2(2页本机补识别)/5"), (2, "scan.pdf p3-4(2页本机补识别)/5"),
                  (1, "scan.pdf p5-5(1页本机补识别)/5")]
        # 第一个请求：第一轮 + 补发一轮，至多一轮；档位 full → degraded
        self.assertEqual(endpoint.names()[:2], ["shard-0001-0005.pdf"] * 2, "第一个请求：第一轮 + 补发一轮，至多一轮")
        self.assertEqual(level_after_first, "degraded")
        self.assertEqual(calls_after_first, chunks)
        self.assertEqual([p["page"] for p in first["pages"]], [1, 2, 3, 4, 5])
        self.assertTrue(all(p["text"].startswith("LOCAL-") for p in first["pages"]), first["pages"])
        self.assertEqual((first["engine"], first["processed_pages"]), ("local", 5))
        # 第二个请求：又一次 unavailable → local；档位 local 后不补发，缺页照旧分块由本机补齐
        self.assertEqual(endpoint.names()[2:], ["shard-0001-0005.pdf"], "第二个请求只发第一轮")
        self.assertEqual(client.state.level, "local")
        self.assertEqual(local.calls, chunks * 2)
        self.assertEqual([p["page"] for p in second["pages"]], [1, 2, 3, 4, 5])
        self.assertTrue(all(p["text"].startswith("LOCAL-") for p in second["pages"]), second["pages"])
        self.assertEqual((second["engine"], second["processed_pages"]), ("local", 5))

    # ── 复读页补救与半页处置（R-11 / R-17 / R-24）────────────────────────────────

    def test_repeat_page_is_remediated_not_passed_down_raw(self):
        repeated = PREFIX + REPEAT_LOOP * 3
        endpoint = FakeEndpoint({
            "shard-0001-0002.pdf": reply_json({"page_count": 2, "pages": [
                {"index": 0, "text": repeated, "finish_reason": "length"},
                {"index": 1, "text": "第二页", "finish_reason": "stop"}]}),
            "page-0001.pdf": reply_page("整页重发结果", "stop"),
        })
        self.install_client(endpoint)
        with patch.object(main, "_run_ocr_batch", _forbid_local), self.assertLogs("main", level="DEBUG") as logs:
            body = self.run_async(self.ocr(marker_pdf(2)))
        self.assertEqual([p["text"] for p in body["pages"]], ["整页重发结果", "第二页"])
        self.assertNotIn(REPEAT_LOOP, body["text"])
        self.assertEqual(endpoint.names(), ["shard-0001-0002.pdf", "page-0001.pdf"], "版面重发成功即止")
        self.assertEqual((body["engine"], body["processed_pages"]), ("deepseek", 2))
        # 每个走在线的请求结束打一行汇总（§7）：只有计数与耗时
        self.assertEqual(self.summary_counts(logs), {
            "engine": "deepseek", "level": "full", "pages": "2", "text_layer": "0",
            "online": "2", "local": "0", "blank": "0", "repeat": "1", "remediated": "rich_layout:1"})
        self.assertNotIn(PREFIX[:12], "\n".join(logs.output))

    def _trimmed_half_page(self, local: _LocalOcr, pages: int = 1):
        """第 1 页在线怎么都没救回、只剩删废字半页的布置（每页一份，第 2 页起在线成功）：返回 (endpoint, 响应体, main 的 INFO 日志)。"""
        endpoint = FakeEndpoint({
            "shard-0001-0001.pdf": reply_page(PREFIX + REPEAT_LOOP * 3, "length"),
            "page-0001.pdf": reply_page("…", "length"),
            "page-0001.png": reply_page("", "length"),
            **regions_loop(1),          # 转正整页、上下两条也都复读：这一页在线没救回
        })
        self.install_client(endpoint, shard_max_pages=1)
        with patch.object(main, "_run_ocr_batch", local), self.assertLogs("main", level="DEBUG") as logs:
            body = self.run_async(self.ocr(marker_pdf(pages)))
        return endpoint, body, logs

    def test_trimmed_half_page_is_replaced_by_local_full_page(self):
        # 混合批次：第 1 页弃用半页、改用本机整页，第 2 页在线成功
        local = _LocalOcr()
        endpoint, body, logs = self._trimmed_half_page(local, pages=2)
        self.assertEqual(sorted(endpoint.names()), ["page-0001-red-bot.png", "page-0001-red-top.png",
                                                    "page-0001-strip-bot.png", "page-0001-strip-top.png",
                                                    "page-0001.pdf", "page-0001.png", "shard-0001-0001.pdf",
                                                    "shard-0002-0002.pdf"], "主批两份各一次 + 复读页每一步重发")
        self.assertEqual(local.calls, [(5, "scan.pdf p1-1(1页难页多路识别)/2")])
        self.assertEqual([(p["page"], p["text"], p["source"]) for p in body["pages"]],
                         [(1, "LOCAL-0", "ocr"), (2, "shard-0002-0002.pdf#p0", "ocr")])
        self.assertEqual(self.marks(body["pages"][0]),
                         {"engine": "local", "remediation": "local_multipass", "attention": True})
        self.assertEqual(body["engine"], "deepseek")  # 第 2 页的最终文本来自在线（R-24）
        self.assertEqual(self.summary_counts(logs), {
            "engine": "deepseek", "level": "full", "pages": "2", "text_layer": "0",
            "online": "1", "local": "1", "blank": "0", "repeat": "1", "remediated": "local_multipass:1"})

    def test_discarded_half_page_does_not_count_as_online_output(self):
        # 同上但整份文档只有这一页：半页被弃用，没有任何一页的最终文本来自在线 → local（R-24 的另一半）。
        # 只有「因本机没认出字而被保留的半页」才算在线产出（见下一个用例）
        local = _LocalOcr()
        endpoint, body, logs = self._trimmed_half_page(local, pages=1)
        self.assertEqual(endpoint.names(), ["shard-0001-0001.pdf", "page-0001.pdf", "page-0001.png",
                                            "page-0001-strip-top.png", "page-0001-strip-bot.png",
                                            "page-0001-red-top.png", "page-0001-red-bot.png"])
        self.assertEqual(local.calls, [HARD_PAGE_BATCH])
        self.assertEqual([(p["page"], p["text"], p["source"]) for p in body["pages"]], [(1, "LOCAL-0", "ocr")])
        self.assertEqual(body["engine"], "local")
        self.assertEqual(self.summary_counts(logs), {
            "engine": "local", "level": "full", "pages": "1", "text_layer": "0",
            "online": "0", "local": "1", "blank": "0", "repeat": "1", "remediated": "local_multipass:1"})

    def test_trimmed_half_page_is_kept_when_local_recognizes_nothing(self):
        local = _LocalOcr(text="  \n ", numbered=False)
        endpoint, body, logs = self._trimmed_half_page(local)
        self.assertEqual(local.calls, [HARD_PAGE_BATCH], "半页先交本机五路试一遍")
        self.assertEqual(body["pages"][0]["text"], PREFIX, "本机一个字也没认出：保留删废字后的半页")
        self.assertEqual(body["engine"], "deepseek")  # 这一页的最终文本来自在线
        self.assertEqual(self.marks(body["pages"][0]), {"engine": "deepseek", "remediation": "trim", "attention": True},
                         "只认出半页：页上带来源，并请人对照原件")
        self.assertEqual(self.summary_counts(logs), {
            "engine": "deepseek", "level": "full", "pages": "1", "text_layer": "0",
            "online": "1", "local": "0", "blank": "0", "repeat": "1", "remediated": "trim:1"})

    def test_exhausted_repeat_page_falls_back_to_local(self):
        endpoint = FakeEndpoint({
            "shard-0001-0002.pdf": reply_json({"page_count": 2, "pages": [
                {"index": 0, "text": "第一页", "finish_reason": "stop"},
                {"index": 1, "text": REPEAT_LOOP * 4, "finish_reason": "length"}]}),  # 纯循环：删废字为空
            "page-0002.pdf": reply_page("", "length"),
            "page-0002.png": reply_page("", "length"),
            **regions_loop(2),
        })
        self.install_client(endpoint)
        local = _LocalOcr()
        with patch.object(main, "_run_ocr_batch", local), self.assertLogs("main", level="DEBUG") as logs, \
                self.assertLogs("online_ocr", level="DEBUG"):
            body = self.run_async(self.ocr(marker_pdf(2)))
        self.assertEqual(endpoint.names(), ["shard-0001-0002.pdf", "page-0002.pdf", "page-0002.png",
                                            "page-0002-strip-top.png", "page-0002-strip-bot.png",
                                            "page-0002-red-top.png", "page-0002-red-bot.png"])
        self.assertEqual(local.calls, [(5, "scan.pdf p2-2(1页难页多路识别)/2")], "只补这一页：本机五路")
        self.assertEqual([(p["page"], p["text"]) for p in body["pages"]], [(1, "第一页"), (2, "LOCAL-0")])
        self.assertEqual(self.marks(body["pages"][1]),
                         {"engine": "local", "remediation": "local_multipass", "attention": True})
        self.assertEqual(self.marks(body["pages"][0]), {"engine": "deepseek"})
        self.assertEqual(body["engine"], "deepseek")  # 混合批次：第 1 页的最终文本来自在线（R-24）
        self.assertEqual(self.summary_counts(logs), {
            "engine": "deepseek", "level": "full", "pages": "2", "text_layer": "0",
            "online": "1", "local": "1", "blank": "0", "repeat": "1", "remediated": "local_multipass:1"})

    def test_no_remediation_once_tier_is_local(self):
        async def scenario():
            endpoint = FakeEndpoint({
                "shard-0001-0001.pdf": reply_page(PREFIX + REPEAT_LOOP * 3, "length"),
                "shard-0002-0002.pdf": raises(httpx.ConnectError("[Errno 111] Connection refused")),
            })
            client = self.install_client(endpoint, shard_max_pages=1)
            client.state.record_failure("unavailable")  # 预置 degraded：这一批再 unavailable 就到 local
            local = _LocalOcr()
            with patch.object(main, "_run_ocr_batch", local):
                body = await self.ocr(marker_pdf(2))
            return body, client, endpoint, local

        body, client, endpoint, local = self.run_async(scenario())
        self.assertEqual(client.state.level, "local")
        # 档位已到 local：不再向端点发任何请求——不补发，复读页也不重发
        self.assertEqual(sorted(endpoint.names()), ["shard-0001-0001.pdf", "shard-0002-0002.pdf"])
        # 缺的第 2 页照旧补识别；第 1 页是复读过的难页：本机五路认一遍再合并，另起一批
        self.assertEqual(local.calls, [(1, "scan.pdf p2-2(1页本机补识别)/2"),
                                       (5, "scan.pdf p1-1(1页难页多路识别)/2")])
        # 复读页的原样文本不得进下游：这一页是本机文本（两页各在一批，都是那批的第 0 张）
        self.assertEqual([(p["page"], p["text"]) for p in body["pages"]], [(1, "LOCAL-0"), (2, "LOCAL-0")])
        self.assertEqual(self.marks(body["pages"][0]), {"engine": "local", "remediation": "local_multipass",
                                                        "attention": True})
        self.assertNotIn(REPEAT_LOOP, body["text"])
        self.assertEqual(body["engine"], "local")

    # ── 难页：转正整页、上下两条救回；救不回的本机五路合并；逐页带来源 ───────────────

    def _repeat_all(self, n: int) -> dict:
        """n 页一份、页页复读的主批路由（页文本都是纯循环，删废字也为空）。"""
        return {"shard-0001-%04d.pdf" % n: reply_json({"page_count": n, "pages": [
            {"index": i, "text": REPEAT_LOOP * 4, "finish_reason": "length"} for i in range(n)]})}

    def _rescued(self, routes: dict) -> dict:
        """一页文档：主批复读 → 每一步按 routes 走；返回响应体（本机引擎不得被调用）。"""
        self.install_client(FakeEndpoint({**self._repeat_all(1), **routes}))
        with patch.object(main, "_run_ocr_batch", _forbid_local), self.assertLogs("main", level="INFO"):
            return self.run_async(self.ocr(marker_pdf(1)))

    def _hard_page(self, local, extra_routes: dict | None = None, content: bytes | None = None, **form) -> dict:
        """一页文档（缺省 MARK-0 的 A4；content 可换别的纸）：在线每一步都复读（extra_routes 可以放行某一步）→ 交本机多路；
        返回响应体。"""
        self.install_client(FakeEndpoint({**self._repeat_all(1), "page-0001.pdf": reply_page("…", "length"),
                                          "page-0001.png": reply_page("…", "length"), **regions_loop(1),
                                          **(extra_routes or {})}))
        with patch.object(main, "_run_ocr_batch", local), self.assertLogs("main", level="INFO"):
            return self.run_async(self.ocr(marker_pdf(1) if content is None else content, **form))

    def test_a_page_that_still_loops_whole_is_rescued_by_the_two_strips(self):
        body = self._rescued({"page-0001.pdf": reply_page("…", "length"), "page-0001.png": reply_page("…", "length"),
                              "page-0001-strip-top.png": reply_page("上半页结果", "stop"),
                              "page-0001-strip-bot.png": reply_page("下半页结果", "stop")})
        self.assertEqual([(p["page"], p["text"], p["source"]) for p in body["pages"]],
                         [(1, "上半页结果\n下半页结果", "ocr")])
        self.assertEqual(self.marks(body["pages"][0]), {"engine": "deepseek", "remediation": "strips"},
                         "完整的一页：只带来源，不用请人对照原件")
        self.assertEqual(body["engine"], "deepseek")

    def test_a_page_rescued_through_the_red_channel_asks_for_a_check_against_the_original(self):
        # 红通道里红章没了，章上的红字（印章文字、红笔批注）也一并没有：这一页可能不完整
        body = self._rescued({"page-0001.pdf": reply_page("…", "length"), "page-0001.png": reply_page("…", "length"),
                              "page-0001-strip-top.png": reply_page("…", "length"),
                              "page-0001-strip-bot.png": reply_page("下半页结果", "stop"),
                              "page-0001-red-top.png": reply_page("上半页结果", "stop")})
        self.assertEqual(body["pages"][0]["text"], "上半页结果\n下半页结果")
        self.assertEqual(self.marks(body["pages"][0]),
                         {"engine": "deepseek", "remediation": "strips_red", "attention": True})

    def test_a_sideways_page_is_turned_before_it_is_resent(self):
        self.patch_main("detect_page_rotation", turned(90))
        endpoint = FakeEndpoint({**self._repeat_all(1), "page-0001.pdf": reply_page("…", "length"),
                                 "page-0001.png": reply_page("…", "length"),
                                 "page-0001-upright.png": reply_page("转正后的结果", "stop")})
        self.install_client(endpoint)
        with patch.object(main, "_run_ocr_batch", _forbid_local), self.assertLogs("main", level="DEBUG") as logs:
            body = self.run_async(self.ocr(marker_pdf(1)))
        self.assertEqual(endpoint.names(), ["shard-0001-0001.pdf", "page-0001.pdf", "page-0001.png",
                                            "page-0001-upright.png"], "转正后整页认出来了：不再切两条")
        self.assertEqual([(p["page"], p["text"]) for p in body["pages"]], [(1, "转正后的结果")])
        self.assertEqual(self.marks(body["pages"][0]), {"engine": "deepseek", "remediation": "upright"})
        self.assertEqual(self.summary_counts(logs)["remediated"], "upright:1")

    def test_a_hard_page_is_recognized_five_ways_and_only_corroborated_lines_are_added(self):
        local = _ScriptedOcr({1: [
            "第一条 投标人名称",                                   # 原样 150 DPI：底稿
            "第一条 投标人名称\n注册资本 壹仟万元整",               # 去红章 150
            "第一条 投标人名称\n注册资木 壹仟万元整",               # 红通道 300：同一行差一个字，算两路一致
            "第一条 投标人名称\n只有这一路读到的内容",               # 去红章 300：没有旁证，不添
            "",                                                    # 去红章 300 二值化：什么也没认出
        ]})
        body = self._hard_page(local)
        self.assertEqual([(p["page"], p["text"]) for p in body["pages"]], [(1, "第一条 投标人名称\n注册资本 壹仟万元整")])
        self.assertEqual(self.marks(body["pages"][0]),
                         {"engine": "local", "remediation": "local_multipass", "attention": True})
        self.assertEqual((body["engine"], body["text"]), ("local", "第一条 投标人名称\n注册资本 壹仟万元整"))
        # 五张图：原样与去红章各一张 150 DPI，红通道、去红章、去红章二值化各一张 300 DPI
        [(count, _detail, images)] = local.calls
        self.assertEqual(count, 5)
        self.assertEqual([img.mode for img in images], ["RGB", "L", "L", "L", "L"])
        base, fine = images[0].size, images[2].size
        self.assertEqual([img.size for img in images], [base, base, fine, fine, fine])
        self.assertAlmostEqual(fine[0] / base[0], 2.0, delta=0.01)
        self.assertAlmostEqual(fine[1] / base[1], 2.0, delta=0.01)

    def test_a_hard_page_is_turned_before_the_local_passes_see_it(self):
        self.patch_main("detect_page_rotation", turned(90))
        local = _ScriptedOcr({1: ["第一条 投标人名称", "", "", "", ""]})
        body = self._hard_page(local)
        self.assertEqual(body["pages"][0]["text"], "第一条 投标人名称")
        [(count, _detail, images)] = local.calls
        self.assertEqual([img.size for img in images], [(1755, 1240)] * 2 + [(3509, 2480)] * 3,
                         "纸是竖版（595×842 点），判成横着扫：五张都是转正之后的横图（后三张是 300 DPI）")

    def test_an_oversized_hard_page_is_not_rendered_past_the_pixel_budget(self):
        # A2 图纸（1191×1684 点）按 300 DPI 渲染是 3480 万像素，四倍于 A4；难页多路要三张这样的图。
        # 高分辨率那三张的整页像素数以「A4 按 300 DPI」为上限，更大的纸按比例降分辨率；底图那两张照旧按请求的分辨率
        doc = fitz.open()
        doc.new_page(width=1191, height=1684).insert_text((72, 96), "MARK-0")
        a2 = doc.tobytes()
        doc.close()
        local = _ScriptedOcr({1: ["第一条 投标人名称", "", "", "", ""]})
        body = self._hard_page(local, content=a2, dpi=100)
        [(count, _detail, images)] = local.calls
        base, fine = images[0].size, images[2].size
        self.assertEqual([img.size for img in images], [base, base, fine, fine, fine])
        self.assertLessEqual(fine[0] * fine[1], main.HARD_PASS_MAX_PIXELS, "三张高分辨率图不超像素上限")
        self.assertGreaterEqual(fine[0] * fine[1], 2 * base[0] * base[1], "仍比底图细得多（底图 100 DPI）")
        self.assertEqual((body["engine"], body["pages"][0]["text"]), ("local", "第一条 投标人名称"))

    def test_image_post_processing_and_fusion_run_off_the_event_loop_thread(self):
        # 去红章、红通道、二值化是逐像素的纯计算，几路合并是纯文本计算：都不碰 PyMuPDF，放到 executor 里跑——
        # 事件循环线程只留页面渲染。占着事件循环线程时，/health 与别的请求都得排队
        seen = {}
        real = {"remove_red": main.remove_red, "binarize": main.binarize, "fuse_lines": main.fuse_lines}

        def spy(name):
            def wrapper(*args):
                seen[name] = threading.get_ident()
                return real[name](*args)
            return wrapper

        class _OnLoop(_ScriptedOcr):
            async def __call__(self, images, detail):
                seen["loop"] = threading.get_ident()  # 本机批次是在事件循环线程上被调度的
                return await super().__call__(images, detail)

        for name in real:
            self.patch_main(name, spy(name))
        self._hard_page(_OnLoop({1: ["第一条 投标人名称", "第一条 投标人名称\n注册资本 壹仟万元整", "", "", ""]}))
        self.assertIn("loop", seen)
        self.assertEqual(set(seen), {"loop", *real}, "去红章调过两次（底图、高分辨率图各一次）、二值化与合并各一次")
        for name in real:
            self.assertNotEqual(seen[name], seen["loop"], f"{name} 不该在事件循环线程上跑")

    def test_a_page_is_not_probed_again_when_the_rescue_already_found_its_orientation(self):
        seen = []

        def probe(img):
            seen.append(img.size)
            return 0

        self.patch_main("detect_page_rotation", probe)
        self._hard_page(_LocalOcr())
        self.assertEqual(len(seen), 1, "补救链走到分条那一步时判过一次：本机多路直接用那个结果")

    def test_a_repeat_page_is_turned_before_the_local_passes_even_if_the_rescue_never_ran(self):
        # 档位已到 local：复读页没有补救过、也就没有人替它判过朝向——本机多路自己判一次（R-33）
        async def scenario():
            endpoint = FakeEndpoint({
                "shard-0001-0001.pdf": reply_page(PREFIX + REPEAT_LOOP * 3, "length"),
                "shard-0002-0002.pdf": raises(httpx.ConnectError("[Errno 111] Connection refused")),
            })
            client = self.install_client(endpoint, shard_max_pages=1)
            client.state.record_failure("unavailable")  # 预置 degraded：这一批再 unavailable 就到 local
            local = _ScriptedOcr({1: ["第一条 投标人名称", "", "", "", ""], 2: ["第二条 投标人名称"]})
            with patch.object(main, "_run_ocr_batch", local), self.assertLogs("main", level="INFO"):
                body = await self.ocr(marker_pdf(2))
            return body, local

        self.patch_main("detect_page_rotation", turned(90))
        body, local = self.run_async(scenario())
        [(count, _detail, images)] = [entry for entry in local.calls if entry[0] == 5]
        self.assertEqual([img.size for img in images], [(1755, 1240)] * 2 + [(3509, 2480)] * 3,
                         "横着扫的复读页：五张都是转正之后的横图")
        self.assertEqual(body["pages"][0]["text"], "第一条 投标人名称")

    def test_a_strip_that_came_back_online_corroborates_a_local_reading(self):
        # 上条在线认出来了、下条怎么都复读：上条的读数和一路本机读数一致才算数；只有在线读到的不添
        line = "第一条 投标人名称\n注册资木 壹仟万元整"
        strip_saved = {"page-0001-strip-top.png": reply_page("第一条 投标人名称\n注册资本 壹仟万元整", "stop"),
                       "page-0001-strip-bot.png": reply_page("…", "length"),
                       "page-0001-red-bot.png": reply_page("…", "length")}
        body = self._hard_page(_ScriptedOcr({1: ["第一条 投标人名称", line, "", "", ""]}), strip_saved)
        self.assertEqual(body["pages"][0]["text"], line, "一路本机 + 在线那一条 = 两路一致：添")
        body = self._hard_page(_ScriptedOcr({1: ["第一条 投标人名称", "", "", "", ""]}), strip_saved)
        self.assertEqual(body["pages"][0]["text"], "第一条 投标人名称", "只有在线读到：不添")

    def test_a_hard_page_gets_its_own_batch_apart_from_plain_missing_pages(self):
        # 第 1 页在线成功、第 2 页复读后救不回（难页）、第 3 页两轮都没回（缺页）：缺页照旧补识别，难页另起一批五路
        async def scenario():
            first = reply_json({"page_count": 3, "pages": [
                {"index": 0, "text": "第一页", "finish_reason": "stop"},
                {"index": 1, "text": REPEAT_LOOP * 4, "finish_reason": "length"}]})      # 少了第 3 页
            down = raises(httpx.ConnectError("[Errno 111] Connection refused"))
            endpoint = FakeEndpoint({"shard-0001-0003.pdf": first, "shard-0003-0003.pdf": down,
                                     "page-0002.pdf": reply_page("", "length"), "page-0002.png": reply_page("", "length"),
                                     **regions_loop(2)})
            client = self.install_client(endpoint)
            local = _LocalOcr()
            with patch.object(main, "_run_ocr_batch", local), self.assertLogs("main", level="INFO"):
                body = await self.ocr(marker_pdf(3))
            return body, client, local

        body, client, local = self.run_async(scenario())
        self.assertEqual(local.calls, [(1, "scan.pdf p3-3(1页本机补识别)/3"), (5, "scan.pdf p2-2(1页难页多路识别)/3")])
        self.assertEqual([(p["page"], p["text"]) for p in body["pages"]], [(1, "第一页"), (2, "LOCAL-0"), (3, "LOCAL-0")])
        self.assertEqual([self.marks(p) for p in body["pages"]], [
            {"engine": "deepseek"},
            {"engine": "local", "remediation": "local_multipass", "attention": True},
            {"engine": "local"}], "缺页只是本机认的：不带补救方式，也不用请人对照原件")
        self.assertEqual((client.state.level, body["engine"]), ("degraded", "deepseek"))

    def test_the_orientation_probe_is_a_small_image_made_outside_the_ocr_lock(self):
        seen = []

        def probe(img):
            seen.append((img.size, main._ocr_lock.locked()))
            return 0

        self.patch_main("detect_page_rotation", probe)
        self._hard_page(_LocalOcr())
        self.assertEqual(len(seen), 1, "只有走到分条这一步的页才判朝向")
        (width, height), locked = seen[0]
        self.assertFalse(locked, "判朝向不占本机识别的锁：在线等着的这段时间 /health 不能显示成在识别")
        self.assertLessEqual(max(width, height), main.ORIENTATION_PROBE_MAX_SIDE)
        self.assertGreater(max(width, height), 500, "太小了看不出字行是横是竖")

    def test_an_orientation_failure_does_not_stop_the_rescue(self):
        def broken(_image):
            raise RuntimeError("detector down")

        self.patch_main("detect_page_rotation", broken)
        self.install_client(FakeEndpoint({**self._repeat_all(1), "page-0001.pdf": reply_page("…", "length"),
                                          "page-0001.png": reply_page("…", "length"),
                                          "page-0001-red-top.png": reply_page("上半页结果", "stop"),
                                          "page-0001-strip-bot.png": reply_page("下半页结果", "stop"),
                                          "page-0001-strip-top.png": reply_page("…", "length")}))
        with patch.object(main, "_run_ocr_batch", _forbid_local), self.assertLogs("main", level="WARNING") as logs:
            body = self.run_async(self.ocr(marker_pdf(1)))
        self.assertEqual(body["pages"][0]["text"], "上半页结果\n下半页结果", "判朝向出错：按不用转接着救")
        self.assertEqual(len(logs.output), 1, logs.output)
        self.assertIn("RuntimeError", logs.output[0])
        self.assertNotIn("detector down", logs.output[0], "只记异常类名")

    def test_the_summary_lists_every_rescue_method_in_chain_order(self):
        # 八页各救在不同的一步，最后一页什么都没剩
        self.patch_main("detect_page_rotation", turned(90))
        loops = reply_page("…", "length")
        routes = {**self._repeat_all(8)}
        for number in range(2, 9):
            routes[f"page-{number:04d}.pdf"] = loops
            routes[f"page-{number:04d}.png"] = loops
            routes.update({f"page-{number:04d}-{suffix}.png": loops for suffix in REGION_SUFFIXES})
        routes.update({
            "page-0001.pdf": reply_page("版面重发结果", "stop"),
            "page-0002.png": reply_page("图片重发结果", "stop"),
            "page-0003-upright.png": reply_page("转正后结果", "stop"),
            "page-0004-strip-top.png": reply_page("上半页结果", "stop"),
            "page-0004-strip-bot.png": reply_page("下半页结果", "stop"),
            "page-0005-strip-bot.png": reply_page("下半页结果", "stop"),
            "page-0005-red-top.png": reply_page("上半页结果", "stop"),
            # 第 7 页的主批文本在循环之前有真实前缀：删废字留得下半页
            "shard-0001-0008.pdf": reply_json({"page_count": 8, "pages": [
                {"index": i, "text": PREFIX + REPEAT_LOOP * 3 if i == 6 else REPEAT_LOOP * 4,
                 "finish_reason": "length"} for i in range(8)]}),
        })
        self.install_client(FakeEndpoint(routes))
        local = _ScriptedOcr({6: ["第一条 投标人名称", "", "", "", ""], 7: [""] * 5, 8: [""] * 5})
        with patch.object(main, "_run_ocr_batch", local), self.assertLogs("main", level="DEBUG") as logs:
            body = self.run_async(self.ocr(marker_pdf(8)))
        self.assertEqual([(p["page"], p["text"]) for p in body["pages"]], [
            (1, "版面重发结果"), (2, "图片重发结果"), (3, "转正后结果"), (4, "上半页结果\n下半页结果"),
            (5, "上半页结果\n下半页结果"), (6, "第一条 投标人名称"), (7, PREFIX), (8, "")])
        self.assertEqual([self.marks(p) for p in body["pages"]], [
            {"engine": "deepseek", "remediation": "rich_layout"},
            {"engine": "deepseek", "remediation": "png"},
            {"engine": "deepseek", "remediation": "upright"},
            {"engine": "deepseek", "remediation": "strips"},
            {"engine": "deepseek", "remediation": "strips_red", "attention": True},
            {"engine": "local", "remediation": "local_multipass", "attention": True},
            {"engine": "deepseek", "remediation": "trim", "attention": True},
            {}], "什么都没剩的空白页不带来源")
        counts = self.summary_counts(logs)
        self.assertEqual((counts["online"], counts["local"], counts["blank"], counts["repeat"]), ("6", "1", "1", "8"))
        self.assertEqual(counts["remediated"],
                         "rich_layout:1,png:1,upright:1,strips:1,strips_red:1,local_multipass:1,trim:1,local:1")

    def test_pages_recognized_by_the_pure_local_path_say_which_engine_did_it(self):
        # 没开在线（知识库解析、生产现状）：认过的页带 engine=local；文字层页没有「谁认的」；都不用请人对照原件
        self.disable_online()
        local = _LocalOcr()
        with patch.object(main, "_run_ocr_batch", local):
            body = self.run_async(self.ocr(mixed_pdf(2, text_layer_pages={2})))
        self.assertEqual([self.marks(p) for p in body["pages"]], [{"engine": "local"}, {}])
        self.assertEqual((body["engine"], body["processed_pages"]), ("local", 2))

    # ── 空白在线页（R-27）──────────────────────────────────────────────────────────

    @staticmethod
    def _blank_first_page_endpoint(blank: str = "") -> FakeEndpoint:
        """三页一份：第 1 页在线回空文本（blank 指定写法），第 2、3 页正常。"""
        return FakeEndpoint({"shard-0001-0003.pdf": reply_json({"page_count": 3, "pages": [
            {"index": 0, "text": blank, "finish_reason": "stop"},
            {"index": 1, "text": "第二页", "finish_reason": "stop"},
            {"index": 2, "text": "第三页", "finish_reason": "stop"}]})})

    def test_a_blank_online_page_is_checked_by_the_local_engine_first_and_then_rescued_online(self):
        # 2xx + stop + 空文本不等于空白页：先交本机复核（只把这一页交本机，主批不补发）。本机认出了字 = 在线读不了
        # 这一页，是难页信号（R-28）：接着走在线补救链。这里版面重发一步就认出来了——这一页算在线产出
        endpoint = self._blank_first_page_endpoint()
        self.install_client(endpoint)
        local = _LocalOcr()
        with patch.object(main, "_run_ocr_batch", local), self.assertLogs("main", level="DEBUG") as logs:
            body = self.run_async(self.ocr(marker_pdf(3)))
        self.assertEqual(local.calls, [(1, "scan.pdf p1-1(1页本机补识别)/3")], "只把这一页交本机")
        self.assertEqual(endpoint.names(), ["shard-0001-0003.pdf", "page-0001.pdf"],
                         "空文本不是失败：主批不补发；补救链第一步就认出来了")
        self.assertEqual([(p["page"], p["text"], p["source"]) for p in body["pages"]],
                         [(1, "page-0001.pdf#p0", "ocr"), (2, "第二页", "ocr"), (3, "第三页", "ocr")])
        self.assertEqual([self.marks(p) for p in body["pages"]],
                         [{"engine": "deepseek", "remediation": "rich_layout"}, {"engine": "deepseek"},
                          {"engine": "deepseek"}])
        self.assertEqual(body["engine"], "deepseek")
        self.assertEqual(self.summary_counts(logs), {
            "engine": "deepseek", "level": "full", "pages": "3", "text_layer": "0",
            "online": "3", "local": "0", "blank": "0", "repeat": "1", "remediated": "rich_layout:1"})
        self.assertEqual(self.summary_line(logs)["empty"], "1", "汇总行记下在线回空文本的页数")

    def test_a_blank_online_page_rescued_through_the_red_channel_asks_for_a_check_against_the_original(self):
        endpoint = self._blank_first_page_endpoint()
        endpoint.routes.update({"page-0001.pdf": reply_page("…", "length"), "page-0001.png": reply_page("…", "length"),
                                **regions_loop(1), "page-0001-red-top.png": reply_page("上半页结果", "stop"),
                                "page-0001-strip-bot.png": reply_page("下半页结果", "stop")})
        self.install_client(endpoint)
        local = _LocalOcr()
        with patch.object(main, "_run_ocr_batch", local), self.assertLogs("main", level="DEBUG") as logs, \
                self.assertLogs("online_ocr", level="INFO"):
            body = self.run_async(self.ocr(marker_pdf(3)))
        self.assertEqual([(p["page"], p["text"]) for p in body["pages"]],
                         [(1, "上半页结果\n下半页结果"), (2, "第二页"), (3, "第三页")])
        self.assertEqual(self.marks(body["pages"][0]),
                         {"engine": "deepseek", "remediation": "strips_red", "attention": True})
        self.assertEqual(self.summary_counts(logs)["remediated"], "strips_red:1")

    def test_a_blank_online_page_the_chain_cannot_rescue_is_recognized_five_ways_and_flagged(self):
        # 补救链每一步都认不出：本机五路认一遍再合并——这一页可能不完整，带 local_multipass 并请人对照原件
        endpoint = self._blank_first_page_endpoint()
        endpoint.routes.update({"page-0001.pdf": reply_page("…", "length"), "page-0001.png": reply_page("…", "length"),
                                **regions_loop(1)})
        self.install_client(endpoint)
        local = _SingleThenFive("第一条 投标人名称", [
            "第一条 投标人名称",                                   # 原样 150 DPI：底稿
            "第一条 投标人名称\n注册资本 壹仟万元整",               # 去红章 150
            "第一条 投标人名称\n注册资木 壹仟万元整",               # 红通道 300：同一行差一个字，算两路一致
            "",                                                    # 去红章 300
            "",                                                    # 去红章 300 二值化
        ])
        with patch.object(main, "_run_ocr_batch", local), self.assertLogs("main", level="DEBUG") as logs, \
                self.assertLogs("online_ocr", level="DEBUG"):
            body = self.run_async(self.ocr(marker_pdf(3)))
        self.assertEqual(local.details(), [(1, "scan.pdf p1-1(1页本机补识别)/3"), (5, "scan.pdf p1-1(1页难页多路识别)/3")],
                         "先单路复核，认出了字再五路")
        self.assertEqual([(p["page"], p["text"]) for p in body["pages"]],
                         [(1, "第一条 投标人名称\n注册资本 壹仟万元整"), (2, "第二页"), (3, "第三页")])
        self.assertEqual([self.marks(p) for p in body["pages"]],
                         [{"engine": "local", "remediation": "local_multipass", "attention": True},
                          {"engine": "deepseek"}, {"engine": "deepseek"}])
        self.assertEqual(body["engine"], "deepseek")  # 其余两页的最终文本来自在线（R-24）
        self.assertEqual(self.summary_counts(logs), {
            "engine": "deepseek", "level": "full", "pages": "3", "text_layer": "0",
            "online": "2", "local": "1", "blank": "0", "repeat": "1", "remediated": "local_multipass:1"})

    def test_a_blank_online_page_is_not_resent_once_the_tier_is_local(self):
        # 档位已到 local：不发任何补救请求，本机认出了字就直接五路
        async def scenario():
            endpoint = FakeEndpoint({
                "shard-0001-0001.pdf": reply_page("", "stop"),
                "shard-0002-0002.pdf": raises(httpx.ConnectError("[Errno 111] Connection refused")),
            })
            client = self.install_client(endpoint, shard_max_pages=1)
            client.state.record_failure("unavailable")  # 预置 degraded：这一批再 unavailable 就到 local
            local = _LocalOcr()
            with patch.object(main, "_run_ocr_batch", local), self.assertLogs("main", level="DEBUG") as logs:
                body = await self.ocr(marker_pdf(2))
            return body, client, endpoint, local, logs

        body, client, endpoint, local, logs = self.run_async(scenario())
        self.assertEqual(client.state.level, "local")
        self.assertEqual(sorted(endpoint.names()), ["shard-0001-0001.pdf", "shard-0002-0002.pdf"], "空文本页不补发")
        self.assertEqual(local.calls, [(2, "scan.pdf p1-2(2页本机补识别)/2"), (5, "scan.pdf p1-1(1页难页多路识别)/2")])
        self.assertEqual([(p["page"], p["text"]) for p in body["pages"]], [(1, "LOCAL-0"), (2, "LOCAL-1")])
        self.assertEqual([self.marks(p) for p in body["pages"]],
                         [{"engine": "local", "remediation": "local_multipass", "attention": True}, {"engine": "local"}])
        self.assertEqual((body["engine"], self.summary_line(logs)["skipped"]), ("local", "0"))

    def test_blank_page_stays_empty_when_local_finds_nothing(self):
        # 本机也一个字没认出 → 该页保持空串，哪一方都不算（空白页是中性页）。在线回的是纯空白，同样算空白页；
        # 本机回的哪怕是纯空白，这一页也留空串
        for local_text in ("", "  \n"):
            with self.subTest(local_text=local_text):
                endpoint = self._blank_first_page_endpoint(blank=" \n\t")
                self.install_client(endpoint)
                local = _LocalOcr(text=local_text, numbered=False)
                with patch.object(main, "_run_ocr_batch", local), self.assertLogs("main", level="DEBUG") as logs:
                    body = self.run_async(self.ocr(marker_pdf(3)))
                self.assertEqual(local.calls, [(1, "scan.pdf p1-1(1页本机补识别)/3")])
                self.assertEqual(endpoint.names(), ["shard-0001-0003.pdf"], "本机也认不出：真是空白页，不走补救链")
                self.assertEqual([(p["page"], p["text"], p["source"]) for p in body["pages"]],
                                 [(1, "", "ocr"), (2, "第二页", "ocr"), (3, "第三页", "ocr")])
                self.assertEqual(body["text"], "\n\n第二页\n\n第三页")
                self.assertEqual(body["engine"], "deepseek")  # 其余两页的最终文本来自在线（R-24）
                counts = self.summary_counts(logs)
                self.assertEqual(counts, {
                    "engine": "deepseek", "level": "full", "pages": "3", "text_layer": "0",
                    "online": "2", "local": "0", "blank": "1", "repeat": "0", "remediated": "-"})
                # 汇总行自洽：pages = 文字层页 + 在线产出 + 本机产出 + 空白页
                self.assertEqual(int(counts["pages"]),
                                 sum(int(counts[key]) for key in ("text_layer", "online", "local", "blank")))

    def test_document_of_blank_pages_is_local(self):
        # 只有一页、在线与本机都回空：没有非空的在线产出 → local
        self.install_client(FakeEndpoint({"shard-0001-0001.pdf": reply_page("", "stop")}))
        local = _LocalOcr(text="", numbered=False)
        with patch.object(main, "_run_ocr_batch", local), self.assertLogs("main", level="DEBUG") as logs:
            body = self.run_async(self.ocr(marker_pdf(1)))
        self.assertEqual(local.calls, [(1, "scan.pdf p1-1(1页本机补识别)/1")], "空文本页先交本机复核")
        self.assertEqual([(p["page"], p["text"], p["source"]) for p in body["pages"]], [(1, "", "ocr")])
        self.assertEqual((body["engine"], body["text"]), ("local", ""))
        self.assertEqual(self.summary_counts(logs), {
            "engine": "local", "level": "full", "pages": "1", "text_layer": "0",
            "online": "0", "local": "0", "blank": "1", "repeat": "0", "remediated": "-"})

    def test_blank_online_page_shares_the_local_pass_with_missing_pages(self):
        # 第 1 页两轮都没回（缺页）、第 2 页在线回空、第 3 页正常：前两页进同一次本机识别，不为本机另起一次；
        # 之后只有第 2 页（在线读不了、本机认出了字）去走补救链
        async def scenario():
            missing_first = reply_json({"page_count": 3, "pages": [
                {"index": 1, "text": "", "finish_reason": "stop"},
                {"index": 2, "text": "第三页", "finish_reason": "stop"}]})
            still_missing = reply_json({"page_count": 1, "pages": []})
            endpoint = FakeEndpoint({"shard-0001-0003.pdf": missing_first, "shard-0001-0001.pdf": still_missing})
            client = self.install_client(endpoint)
            local = _LocalOcr()
            with patch.object(main, "_run_ocr_batch", local), self.assertLogs("main", level="DEBUG") as logs:
                body = await self.ocr(marker_pdf(3))
            return body, client, endpoint, local, logs

        body, client, endpoint, local, logs = self.run_async(scenario())
        self.assertEqual(endpoint.names(), ["shard-0001-0003.pdf", "shard-0001-0001.pdf", "page-0002.pdf"],
                         "缺的页补发一轮；空文本页不补发，只在认出了字之后走补救链")
        self.assertEqual((client.state.level, client.state.last_failure_at), ("full", None), "缺页与空文本都不是端点不健康的证据")
        self.assertEqual(local.calls, [(2, "scan.pdf p1-2(2页本机补识别)/3")], "缺页与空白页同一次本机识别")
        self.assertEqual([(p["page"], p["text"]) for p in body["pages"]],
                         [(1, "LOCAL-0"), (2, "page-0002.pdf#p0"), (3, "第三页")])
        self.assertEqual([self.marks(p) for p in body["pages"]],
                         [{"engine": "local"}, {"engine": "deepseek", "remediation": "rich_layout"}, {"engine": "deepseek"}])
        self.assertEqual(body["engine"], "deepseek")
        self.assertEqual(self.summary_counts(logs), {
            "engine": "deepseek", "level": "full", "pages": "3", "text_layer": "0",
            "online": "2", "local": "1", "blank": "0", "repeat": "1", "remediated": "rich_layout:1"})

    # ── 补救时间预算（R-30）────────────────────────────────────────────────────────

    def _slow_repeat_round(self, pages: int):
        """主批的路由：压 0.4 秒再回，页页复读。"""
        async def slow(request, name):
            await asyncio.sleep(0.4)
            return httpx.Response(200, json={"page_count": pages, "pages": [
                {"index": i, "text": REPEAT_LOOP * 4, "finish_reason": "length"} for i in range(pages)]})
        return slow

    def test_once_the_rescue_budget_is_spent_repeat_pages_go_straight_to_the_local_multipass(self):
        # 端点慢：主批回来时预算已过。复读页一步都不补发，直接交本机多路并带上标记——接口那头不会等到批超时重发
        self.patch_main("RESCUE_DEADLINE_S", 0.2)
        self.patch_main("detect_page_rotation", turned(90))  # 没有人替这些页判过朝向：本机多路自己判（R-33）
        endpoint = FakeEndpoint({"shard-0001-0002.pdf": self._slow_repeat_round(2)})
        client = self.install_client(endpoint)
        local = _ScriptedOcr({1: ["第一条 投标人名称", "", "", "", ""], 2: ["第二条 投标人名称", "", "", "", ""]})
        with patch.object(main, "_run_ocr_batch", local), self.assertLogs("main", level="DEBUG") as logs, \
                self.assertLogs("online_ocr", level="DEBUG"):
            body = self.run_async(self.ocr(marker_pdf(2)))
        self.assertEqual(endpoint.names(), ["shard-0001-0002.pdf"], "主批之后一个补救请求都没发")
        self.assertEqual(local.details(), [(5, "scan.pdf p1-1(1页难页多路识别)/2"), (5, "scan.pdf p2-2(1页难页多路识别)/2")])
        for _count, _detail, images in local.calls:
            self.assertEqual([img.size for img in images], [(1755, 1240)] * 2 + [(3509, 2480)] * 3)
        self.assertEqual([(p["page"], p["text"]) for p in body["pages"]], [(1, "第一条 投标人名称"), (2, "第二条 投标人名称")])
        self.assertEqual([self.marks(p) for p in body["pages"]],
                         [{"engine": "local", "remediation": "local_multipass", "attention": True}] * 2)
        summary = self.summary_line(logs)
        # 没发的请求：每页七步（版面重发、图片重发、转正整页、上下两条、两条红通道）
        self.assertEqual((summary["repeat"], summary["remediated"], summary["skipped"]), ("2", "local_multipass:2", "14"))
        self.assertEqual((client.state.level, body["engine"]), ("full", "local"))

    def test_the_resend_round_is_not_sent_once_the_rescue_budget_is_spent(self):
        self.patch_main("RESCUE_DEADLINE_S", 0.2)
        async def slow(request, name):
            await asyncio.sleep(0.4)
            return httpx.Response(200, json={"page_count": 2, "pages": [{"index": 0, "text": "第一页", "finish_reason": "stop"}]})

        endpoint = FakeEndpoint({"shard-0001-0002.pdf": slow})
        client = self.install_client(endpoint)
        local = _LocalOcr()
        with patch.object(main, "_run_ocr_batch", local), self.assertLogs("main", level="DEBUG") as logs:
            body = self.run_async(self.ocr(marker_pdf(2)))
        self.assertEqual(endpoint.names(), ["shard-0001-0002.pdf"], "缺的第 2 页不补发：直接交本机")
        self.assertEqual(local.calls, [(1, "scan.pdf p2-2(1页本机补识别)/2")])
        self.assertEqual([(p["page"], p["text"]) for p in body["pages"]], [(1, "第一页"), (2, "LOCAL-0")])
        self.assertEqual([self.marks(p) for p in body["pages"]], [{"engine": "deepseek"}, {"engine": "local"}],
                         "缺页只是本机认的：不带补救方式")
        self.assertEqual((self.summary_line(logs)["skipped"], client.state.level), ("1", "full"))

    def test_a_request_that_finishes_in_time_rescues_as_usual(self):
        self.patch_main("RESCUE_DEADLINE_S", 3600)
        body = self._rescued({"page-0001.pdf": reply_page("…", "length"), "page-0001.png": reply_page("图片重发结果", "stop")})
        self.assertEqual((body["pages"][0]["text"], self.marks(body["pages"][0])),
                         ("图片重发结果", {"engine": "deepseek", "remediation": "png"}))

    # ── 未预期异常（R-18）─────────────────────────────────────────────────────────

    def test_unexpected_online_exception_falls_back_to_local_for_the_whole_document(self):
        client = self.install_client(FakeEndpoint())

        async def boom(content, page_offset=0):
            raise RuntimeError("bug in the online branch")

        local = _LocalOcr()
        with patch.object(client, "recognize_pdf", boom), patch.object(main, "_run_ocr_batch", local), \
                self.assertLogs("main", level="ERROR") as logs:
            body = self.run_async(self.ocr(marker_pdf(3)))
        self.assertEqual(len(logs.output), 1)
        self.assertIn("[online-ocr]", logs.output[0])
        self.assertIn("RuntimeError", "\n".join(logs.output))
        self.assertEqual(local.calls, [(3, "scan.pdf p1-3(3页OCR)/3")], "整份文档走现有本机路径")
        self.assertEqual([(p["page"], p["text"], p["source"]) for p in body["pages"]],
                         [(1, "LOCAL-0", "ocr"), (2, "LOCAL-1", "ocr"), (3, "LOCAL-2", "ocr")])
        self.assertEqual((body["engine"], body["processed_pages"], body["page_count"]), ("local", 3, 3))
        self.assertEqual((main._online_requests, client.state.level), (0, "full"))

    def test_cancellation_is_not_swallowed_by_the_fallback(self):
        # CancelledError 是 BaseException：在线分支不得吞掉它去跑整份文档的本机识别
        client = self.install_client(FakeEndpoint())
        local = _LocalOcr()

        async def scenario():
            entered = asyncio.Event()

            async def hang(content, page_offset=0):
                entered.set()
                await asyncio.sleep(5)

            with patch.object(client, "recognize_pdf", hang), patch.object(main, "_run_ocr_batch", local):
                task = asyncio.create_task(self.ocr(marker_pdf(2)))
                await asyncio.wait_for(entered.wait(), 5)
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task
            return main._online_requests

        self.assertEqual(self.run_async(scenario()), 0)
        self.assertEqual(local.calls, [])

    # ── 客户端构造失败、单页补救抛错（终审 F-8）────────────────────────────────────

    def test_client_construction_failure_falls_back_to_local_without_failing_the_request(self):
        # 在线客户端构造抛错（今天不可达：取值在导入时已校验）——在线只是增益：记一条 ERROR，整份文档走现有
        # 本机路径，请求照常 200；不占在线请求计数
        def broken():
            raise RuntimeError("bug while constructing the client")

        local = _LocalOcr()
        with patch.object(main, "_get_online_client", broken), patch.object(main, "_run_ocr_batch", local), \
                self.assertLogs("main", level="ERROR") as logs:
            response = self.run_async(main.ocr_file(file=_Upload(marker_pdf(3)), dpi=150, max_pages=10,
                                                    page_range=None, engine="auto"))
            body = json.loads(response.body)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(len(logs.output), 1, logs.output)
        self.assertIn("[online-ocr]", logs.output[0])
        self.assertIn("RuntimeError", "\n".join(logs.output))
        self.assertEqual(local.calls, [(3, "scan.pdf p1-3(3页OCR)/3")], "整份文档走现有本机路径")
        self.assertEqual([(p["page"], p["text"]) for p in body["pages"]],
                         [(1, "LOCAL-0"), (2, "LOCAL-1"), (3, "LOCAL-2")])
        self.assertEqual((body["engine"], body["processed_pages"]), ("local", 3))
        self.assertEqual(main._online_requests, 0)

    def _repeat_response(self, n: int):
        return reply_json({"page_count": n, "pages": [
            {"index": i, "text": PREFIX + REPEAT_LOOP * 3, "finish_reason": "length"} for i in range(n)]})

    def test_one_page_remediation_raising_only_sends_that_page_to_local(self):
        # 某一页的补救抛了未预期异常——只算这一页补救不成：落本机、计入 local；其余页的补救照常，请求等它们
        # 全部结束（不脱队继续跑）；不记降级；一条 WARN，不带页文本
        async def scenario():
            async def hold(request, name):
                arrived.set()
                await released.wait()
                return page_response("FIXED-3", "stop")

            arrived, released = asyncio.Event(), asyncio.Event()
            endpoint = FakeEndpoint({
                "shard-0001-0003.pdf": self._repeat_response(3),
                "page-0001.pdf": reply_page("FIXED-1", "stop"),
                "page-0002.pdf": reply_page("FIXED-2", "stop"),
                "page-0003.pdf": hold,  # 第 3 页的补救压住不放：请求不得在它结束前完成
            })
            client = self.install_client(endpoint)
            real_remediate = main.remediate_length_page

            async def flaky(client_, page_pdf, number, **kwargs):
                if number == 2:
                    raise RuntimeError("SENTINEL-EXC-WITH-PAGE-TEXT " + kwargs["text"][:12])
                return await real_remediate(client_, page_pdf, number, **kwargs)

            loop = asyncio.get_running_loop()
            unhandled = []
            loop.set_exception_handler(lambda _loop, context: unhandled.append(context))
            local = _LocalOcr()
            try:
                with patch.object(main, "remediate_length_page", flaky), \
                        patch.object(main, "_run_ocr_batch", local), \
                        spy_failures(client) as record, \
                        self.assertLogs("main", level="DEBUG") as logs:
                    task = asyncio.create_task(self.ocr(marker_pdf(3)))
                    await asyncio.wait_for(arrived.wait(), 5)
                    await asyncio.sleep(0.01)
                    done_while_page_3_in_flight = task.done()
                    released.set()
                    body = await asyncio.wait_for(task, 5)
            finally:
                loop.set_exception_handler(None)
            return (body, local, client, record, done_while_page_3_in_flight, unhandled, logs)

        body, local, client, record, done_early, unhandled, logs = self.run_async(scenario())
        self.assertFalse(done_early, "第 3 页的补救还在飞：请求必须等它，不得先返回")
        self.assertEqual([(p["page"], p["text"]) for p in body["pages"]],
                         [(1, "FIXED-1"), (2, "LOCAL-0"), (3, "FIXED-3")])
        self.assertEqual((body["engine"], body["processed_pages"]), ("deepseek", 3))
        self.assertEqual(local.calls, [(5, "scan.pdf p2-2(1页难页多路识别)/3")], "只有第 2 页交本机（多路一批）")
        self.assertEqual(self.summary_counts(logs)["local"], "1")
        warning = [line for line in logs.output if "remediate page=2 raised" in line]
        self.assertEqual(len(warning), 1, logs.output)
        self.assertIn("RuntimeError", warning[0])
        self.assertNotIn("SENTINEL-EXC-WITH-PAGE-TEXT", warning[0])  # 不带异常消息：里面可能有页文本
        record.assert_not_called()
        self.assertEqual(client.state.level, "full")
        self.assertEqual(unhandled, [], "没有未处理的异常")

    def test_cancellation_raised_inside_a_remediation_is_not_swallowed(self):
        # 补救协程自己抛 CancelledError（BaseException）：不得按「这一页补救不成」吞掉去跑本机
        async def scenario():
            endpoint = FakeEndpoint({"shard-0001-0002.pdf": self._repeat_response(2)})
            client = self.install_client(endpoint)

            async def cancelled(client_, page_pdf, number, **kwargs):
                raise asyncio.CancelledError()

            local = _LocalOcr()
            with patch.object(main, "remediate_length_page", cancelled), \
                    patch.object(main, "_run_ocr_batch", local):
                task = asyncio.create_task(self.ocr(marker_pdf(2)))
                with self.assertRaises(asyncio.CancelledError):
                    await task
            return main._online_requests, local.calls, client.state.level

        self.assertEqual(self.run_async(scenario()), (0, [], "full"))

    # ── 日志不含响应体（终审 F-2）────────────────────────────────────────────────

    def test_no_log_line_during_an_online_request_carries_a_response_body(self):
        # 哨兵：主批的 413 HTML 体、补救重发的 401 错误体、补救重发的畸形 2xx 体里各放一个独一无二的串——
        # 这次 /ocr 请求期间 main / online_ocr / httpx 三个记录器的全部日志记录里不得出现任何一个
        sentinels = ("SENTINEL-413-BODY", "SENTINEL-401-BODY", "SENTINEL-MALFORMED-BODY")
        hits = {"n": 0}

        async def too_big_once(request, name):
            # 单页补发的文件名与第一轮相同（按页号起名）：按调用次数分路——第一次 413，补发成功
            hits["n"] += 1
            if hits["n"] == 1:
                return httpx.Response(413, text=f"<html>{sentinels[0]}</html>")
            return await ok_from_upload(request, name)

        async def scenario():
            endpoint = FakeEndpoint({
                "shard-0001-0001.pdf": reply_page(PREFIX + REPEAT_LOOP * 3, "length"),  # 复读页 → 进补救
                "shard-0002-0002.pdf": too_big_once,  # 不计降级的失败
                "page-0001.pdf": reply(401, json={"error": {"message": f"bad key {sentinels[1]}"}}),
                "page-0001.png": reply(200, text=f"<html>{sentinels[2]}</html>"),
                **{f"page-0001-{suffix}.png": reply(401, json={"error": {"message": f"bad key {sentinels[1]}"}})
                   for suffix in REGION_SUFFIXES},
            })
            self.install_client(endpoint, shard_max_pages=1)
            local = _LocalOcr()
            with patch.object(main, "_run_ocr_batch", local), \
                    self.assertLogs("main", level="DEBUG") as main_logs, \
                    self.assertLogs("online_ocr", level="DEBUG") as client_logs, \
                    self.assertLogs("httpx", level="INFO") as transport_logs:
                body = await self.ocr(marker_pdf(2))
            return body, endpoint, local, main_logs.output, client_logs.output, transport_logs.output

        body, endpoint, local, main_logs, client_logs, transport_logs = self.run_async(scenario())
        # 布置自证：主批一份复读、一份 413 后补发成功；复读页两次重发都不成，交本机
        self.assertEqual(endpoint.names(), ["shard-0001-0001.pdf", "shard-0002-0002.pdf", "shard-0002-0002.pdf",
                                            "page-0001.pdf", "page-0001.png", "page-0001-strip-top.png",
                                            "page-0001-strip-bot.png", "page-0001-red-top.png",
                                            "page-0001-red-bot.png"])
        self.assertEqual([(p["page"], p["text"]) for p in body["pages"]],
                         [(1, "LOCAL-0"), (2, "shard-0002-0002.pdf#p0")])
        # 三类日志都真的打过：汇总行、每批告警（只有第一轮有失败）、补救行、httpx 每请求一行
        self.assertTrue(any("[online-ocr] engine=" in line for line in main_logs), main_logs)
        warning = [line for line in client_logs if "[online-ocr] batch failures" in line]
        self.assertEqual(len(warning), 1, client_logs)
        self.assertIn("http_4xx=1[413]", warning[0])
        self.assertTrue(any("remediate page=1" in line for line in client_logs), client_logs)
        self.assertEqual(len(transport_logs), len(endpoint.requests))
        for sentinel in sentinels:
            self.assertNotIn(sentinel, "\n".join(main_logs + client_logs + transport_logs))

    # ── /health、单例客户端、不持锁、engine 表单参数 ───────────────────────────────

    def test_health_reports_online_segment(self):
        self.patch_main("ONLINE_FULL_CONCURRENCY", 12)  # 钉住配置值：不从运行环境读 OCR_ONLINE_CONCURRENCY
        with patch.object(main, "_online_client", None):
            online = self.run_async(main.health())["online"]
            self.assertIsNone(main._online_client, "/health 只读，不为上报创建客户端")
        self.assertEqual(online, {"enabled": True, "level": "full", "concurrency": 12})

    def test_health_reflects_degraded_and_local_levels(self):
        client = self.install_client(FakeEndpoint())

        def online():
            return self.run_async(main.health())["online"]

        self.assertEqual(online(), {"enabled": True, "level": "full", "concurrency": 12})
        client.state.record_failure("rate_limit")
        self.assertEqual(online(), {"enabled": True, "level": "degraded", "concurrency": 8})
        client.state.record_failure("unavailable")
        # enabled 仍为 True：开关是开的，只是在线此刻不可用
        self.assertEqual(online(), {"enabled": True, "level": "local", "concurrency": 0})

    def test_client_is_created_lazily_once_from_config(self):
        self.patch_main("ONLINE_FULL_CONCURRENCY", 5)
        self.patch_main("ONLINE_DEGRADED_CONCURRENCY", 3)
        self.patch_main("ONLINE_SHARD_MAX_MB", 20)
        self.patch_main("ONLINE_SHARD_MAX_PAGES", 50)
        self.patch_main("ONLINE_RECOVER_MS", 60_000)
        self.patch_main("ONLINE_OCR_URL", ENDPOINT)
        with patch.object(main, "_online_client", None):
            first = main._get_online_client()
            self.assertIs(main._get_online_client(), first, "全进程只建一个：降级档位挂在它身上")
            self.assertIs(main._online_client, first)
        self.addCleanup(self.run_async, first.aclose())
        self.assertEqual((first.state.full_concurrency, first.state.degraded_concurrency, first.state.recover_ms),
                         (5, 3, 60_000))
        self.assertEqual((first.shard_max_mb, first.shard_max_pages), (20, 50))
        self.assertEqual((first._api_key, first._base_url), (API_KEY, ENDPOINT))

    def test_shutdown_closes_the_online_client_if_created(self):
        client = self.install_client(FakeEndpoint())
        with patch.object(main, "stop_hybrid_server"):
            self.run_async(main._shutdown())
        self.assertTrue(client._http.is_closed)

    def test_shutdown_without_online_client_is_a_noop(self):
        with patch.object(main, "_online_client", None), patch.object(main, "stop_hybrid_server"):
            self.run_async(main._shutdown())

    def test_startup_logs_online_status_without_the_key(self):
        self.patch_main("ONLINE_OCR_URL", ENDPOINT)
        self.patch_main("ONLINE_FULL_CONCURRENCY", 12)  # 钉住配置值：不从运行环境读 OCR_ONLINE_CONCURRENCY
        with patch.object(main, "get_engine"), self.assertLogs("main", level="INFO") as logs:
            self.run_async(main._warmup())
        status = [line for line in logs.output if "online status" in line]
        self.assertEqual(len(status), 1, logs.output)
        for fragment in ("enabled=True", "level=full", "concurrency=12", "endpoint_host=ocr.example.invalid"):
            self.assertIn(fragment, status[0])
        self.assertNotIn(API_KEY, "\n".join(logs.output))

    def test_enabled_switch_without_api_key_stays_local(self):
        self.patch_main("ONLINE_API_KEY", "")
        self.patch_main("ONLINE_FULL_CONCURRENCY", 12)  # 钉住配置值：不从运行环境读 OCR_ONLINE_CONCURRENCY
        self.assertFalse(main._online_enabled())
        online = self.run_async(main.health())["online"]
        self.assertEqual(online, {"enabled": False, "level": "full", "concurrency": 12})
        local = _LocalOcr()
        with patch.object(main, "_online_client", None), patch.object(main, "_run_ocr_batch", local):
            body = self.run_async(self.ocr(marker_pdf(2)))
            self.assertIsNone(main._online_client, "开关开了但没密钥：不建客户端")
        self.assertEqual(local.calls, [(2, "scan.pdf p1-2(2页OCR)/2")])
        self.assertEqual((body["engine"], body["processed_pages"]), ("local", 2))
        with patch.object(main, "get_engine"), self.assertLogs("main", level="WARNING") as logs:
            self.run_async(main._warmup())
        self.assertEqual(len(logs.output), 1)
        self.assertIn("DEEPSEEK_API_KEY", logs.output[0])

    def test_non_https_endpoint_url_counts_as_not_enabled(self):
        # R-48：http:// 的端点地址会把密钥明文外送——按未启用处理，不给回环地址例外
        self.patch_main("ONLINE_OCR_URL", "http://ocr.example.invalid/v1/tools/ocr")
        self.patch_main("ONLINE_FULL_CONCURRENCY", 12)  # 钉住配置值：不从运行环境读 OCR_ONLINE_CONCURRENCY
        self.assertFalse(main._online_enabled())
        self.assertIn("https", main._online_blocker())
        online = self.run_async(main.health())["online"]
        self.assertEqual(online, {"enabled": False, "level": "full", "concurrency": 12})
        endpoint = FakeEndpoint()
        self.install_client(endpoint)
        local = _LocalOcr()
        with patch.object(main, "_run_ocr_batch", local):
            body = self.run_async(self.ocr(marker_pdf(2)))
        self.assertEqual(endpoint.requests, [], "一个请求都不发")
        self.assertEqual((local.calls, body["engine"], body["processed_pages"]),
                         ([(2, "scan.pdf p1-2(2页OCR)/2")], "local", 2))
        # 启动状态行照「未开启」的路径给出原因：状态行 enabled=False 带原因，再一条 WARNING
        with patch.object(main, "get_engine"), self.assertLogs("main", level="INFO") as logs:
            self.run_async(main._warmup())
        warning = [line for line in logs.output if "在线识别未启用" in line]
        self.assertEqual(len(warning), 1, logs.output)
        self.assertIn("https", warning[0])
        self.assertTrue(any("enabled=False" in line and "https" in line for line in logs.output), logs.output)

    def test_unparseable_endpoint_url_counts_as_not_enabled_instead_of_raising(self):
        # 地址连 urlsplit 都解析不了（残缺的 IPv6 字面量）：同样是「不是 https」，不抛
        self.patch_main("ONLINE_OCR_URL", "http://[::1/v1/tools/ocr")
        self.assertFalse(main._online_enabled())
        self.assertEqual(self.run_async(main.health())["online"]["enabled"], False)

    def test_online_never_holds_ocr_lock(self):
        async def scenario():
            arrived = asyncio.Event()
            release = asyncio.Event()

            async def hold(request, name):
                arrived.set()
                await release.wait()
                return await ok_from_upload(request, name)

            self.install_client(FakeEndpoint({"shard-0001-0003.pdf": hold}))
            with patch.object(main, "_run_ocr_batch", _forbid_local):
                task = asyncio.create_task(self.ocr(marker_pdf(3)))
                await asyncio.wait_for(arrived.wait(), 5)
                pending = await main.health()  # 在线识别进行中（异步未决）
                lock_held = main._ocr_lock.locked()
                release.set()
                body = await asyncio.wait_for(task, 5)
            return pending, lock_held, body

        pending, lock_held, body = self.run_async(scenario())
        self.assertIs(pending["busy"], False)
        self.assertNotIn("busy_detail", pending)
        self.assertFalse(lock_held)
        self.assertEqual(pending["online"], {"enabled": True, "level": "full", "concurrency": 12})
        self.assertEqual((body["engine"], body["processed_pages"]), ("deepseek", 3))

    def test_request_engine_local_bypasses_online_even_when_enabled(self):
        # 后续裁定 6（知识库不走在线）的服务端一半：engine=local 不碰在线客户端、不调 try_recover、不占在线请求计数
        client = self.install_client(FakeEndpoint())
        client.state.record_failure("unavailable")  # degraded 且冷却已满：engine=auto 本会升档走在线
        self.expire_cooldown(client)

        async def forbidden(content, page_offset=0):
            raise AssertionError("engine=local 不得联系在线端点")

        local = _LocalOcr()
        counter_seen = []

        async def fake_batch(images, detail):
            counter_seen.append(main._online_requests)
            return await local(images, detail)

        with patch.object(client, "recognize_pdf", forbidden), \
                patch.object(client.state, "try_recover", wraps=client.state.try_recover) as recover, \
                patch.object(main, "_run_ocr_batch", fake_batch):
            body = self.run_async(self.ocr(marker_pdf(2), engine="local"))
        recover.assert_not_called()
        self.assertEqual(counter_seen, [0])
        self.assertEqual(local.calls, [(2, "scan.pdf p1-2(2页OCR)/2")])
        self.assertEqual((body["engine"], body["processed_pages"]), ("local", 2))
        self.assertEqual((client.state.level, client.state.last_recover_at), ("degraded", None))  # 档位不变

    def test_engine_form_param_rejects_unknown_value(self):
        local = _LocalOcr()
        for value in ("fast", "Auto", "LOCAL", ""):  # 区分大小写
            with self.subTest(engine=value), patch.object(main, "_run_ocr_batch", local):
                with self.assertRaises(HTTPException) as raised:
                    self.run_async(self.ocr(marker_pdf(2), engine=value))
                self.assertEqual((raised.exception.status_code, raised.exception.detail), (400, "Invalid engine"))
        self.assertEqual(local.calls, [])


class OnlineUploadContentTest(_OnlineTestCase):
    """端点实际收到的上传字节（R-52）：三个上传点都只带页面上看得见的内容。源 PDF「什么都带」，哨兵表在 test_online_ocr。"""

    def setUp(self):
        self.enable_online()

    def assert_upload_carries_only_visible_content(self, source: bytes, uploaded: bytes, pages: list, label: str) -> None:
        """pages = 这一份上传里应有的文档页号（1-based）：不该外发的一个都不在；这些页上的表单字段原样在；
        别的页上的表单字段不跟来；第 1 页的图片流里的附属信息不在、图还在且像素不变；打开、取文字、渲染都不产生
        MuPDF 告警。"""
        for name, needle in UPLOAD_LEAKS.items():
            self.assertNotIn(needle, uploaded, f"{label}：{name}")
        self.assertEqual(object_hits(uploaded, UPLOAD_LEAKS), [], f"{label}：解压后逐对象查")
        # 图片流逐条看编码字节——object_hits 看到的是解码后的像素，查不到 JPEG 段里的哨兵
        self.assertEqual(image_stream_hits(uploaded, IMAGE_LEAKS), [], f"{label}：逐条图片流查")
        self.assertEqual(image_pixels(uploaded), [PAGE1_IMAGE_PIXELS] if 1 in pages else [], f"{label}：第 1 页的那张图在、像素不变")
        for number, value in enumerate(FIELD_VALUES, start=1):
            if number in pages:
                self.assertIn(value.encode(), uploaded, f"{label}：第 {number} 页的表单填写值要在")
            else:
                self.assertNotIn(value.encode(), uploaded, f"{label}：第 {number} 页不在这一份里，它的表单字段不得跟来")
        for name, needle in UPLOAD_KEEPS.items():
            if KEEP_PAGE[name] in pages:
                self.assertIn(needle, uploaded, f"{label}：{name}")
            else:
                self.assertNotIn(needle, uploaded, f"{label}：第 {KEEP_PAGE[name]} 页不在这一份里，它的内容不得跟来（{name}）")
        fitz.TOOLS.reset_mupdf_warnings()
        with fitz.open(stream=uploaded, filetype="pdf") as doc:
            self.assertEqual(len(doc), len(pages), label)
            widgets = [pair for page in doc for pair in field_pairs(page.widgets())]
            for page in doc:
                page.get_text()
                page.get_pixmap(dpi=72)
            self.assertEqual(fitz.TOOLS.mupdf_warnings(), "", label)
        expected = [entry for number, entries in widgets_by_page(source).items() if number in pages for entry in entries]
        self.assertEqual(widgets, expected, f"{label}：表单字段的（字段名，填写值）原样")

    # ── 三个上传点各一条 ──────────────────────────────────────────────────────────

    def test_whole_document_upload_carries_only_what_is_visible_on_the_pages(self):
        # 上传点一：待识别页恰好是全部页——main 把原字节交给客户端，客户端分份时每份都重建（_split_doc）
        source = annotated_pdf()
        assert_source_carries_every_sentinel(self, source)
        endpoint = FakeEndpoint()
        self.install_client(endpoint)
        with patch.object(main, "_run_ocr_batch", _forbid_local):
            body = self.run_async(self.ocr(source))
        self.assertEqual((body["engine"], body["processed_pages"]), ("deepseek", 3), "布置自证：三页全部在线")
        self.assertEqual(endpoint.names(), ["shard-0001-0003.pdf"])
        self.assert_upload_carries_only_visible_content(source, multipart_parts(endpoint.requests[0])["file"][2], [1, 2, 3],
                                                        "shard-0001-0003.pdf")

    def test_partial_pages_upload_carries_only_what_is_visible_on_the_pages(self):
        # 上传点二：待识别页只是部分页（第 3 页是文字层）——main._sub_pdf 先抽一份子 PDF，客户端分份时再重建一次
        source = annotated_pdf(text_layer_pages=(3,))
        endpoint = FakeEndpoint()
        self.install_client(endpoint)
        with patch.object(main, "_run_ocr_batch", _forbid_local):
            body = self.run_async(self.ocr(source))
        self.assertEqual([p["source"] for p in body["pages"]], ["ocr", "ocr", "text-layer"], "布置自证：第 3 页不进识别")
        self.assertEqual(endpoint.names(), ["shard-0001-0002.pdf"])
        self.assert_upload_carries_only_visible_content(source, multipart_parts(endpoint.requests[0])["file"][2], [1, 2],
                                                        "shard-0001-0002.pdf")
        # main._sub_pdf 的产物本身（第一轮交给客户端的那一份；复读页补救直接上传的也是它）
        with fitz.open(stream=source, filetype="pdf") as doc:
            first_sub = main._sub_pdf(doc, [1, 2])
        self.assert_upload_carries_only_visible_content(source, first_sub, [1, 2], "main._sub_pdf(doc, [1, 2])")

    def test_remediation_resend_uploads_only_what_is_visible_on_that_page(self):
        # 上传点三：复读页补救。端点对第 1 页回 finish_reason=length → remediate_length_page 做版面识别重发——
        # 那份单页子 PDF 是 main._sub_pdf 的产物，直接上传，不再经客户端重建
        source = annotated_pdf()
        endpoint = FakeEndpoint({
            "shard-0001-0003.pdf": reply_json({"page_count": 3, "pages": [
                {"index": 0, "text": PREFIX + REPEAT_LOOP * 3, "finish_reason": "length"},
                {"index": 1, "text": "第二页", "finish_reason": "stop"},
                {"index": 2, "text": "第三页", "finish_reason": "stop"}]}),
            "page-0001.pdf": reply_page("整页重发结果", "stop"),
        })
        self.install_client(endpoint)
        with patch.object(main, "_run_ocr_batch", _forbid_local), self.assertLogs("main", level="DEBUG") as logs:
            body = self.run_async(self.ocr(source))
        self.assertEqual([p["text"] for p in body["pages"]], ["整页重发结果", "第二页", "第三页"], "布置自证：第 1 页经版面重发救回")
        self.assertEqual(self.summary_counts(logs)["remediated"], "rich_layout:1")
        self.assertEqual(endpoint.names(), ["shard-0001-0003.pdf", "page-0001.pdf"], "版面重发成功即止")
        shard, resend = (multipart_parts(request)["file"][2] for request in endpoint.requests)
        self.assert_upload_carries_only_visible_content(source, shard, [1, 2, 3], "shard-0001-0003.pdf")
        self.assert_upload_carries_only_visible_content(source, resend, [1], "page-0001.pdf")

    # ── 图层里的内容 ─────────────────────────────────────────────────────────────

    def test_content_in_a_layer_is_never_uploaded(self):
        # 属于图层的注释与表单字段（注释对象带 /OC）整条不带：关闭图层里的在源页面上不显示，上传件不带 OCProperties，
        # 照留的话到了识别端就显示出来了；打开图层里的也一并去掉
        source = layer_pdf()
        endpoint = FakeEndpoint()
        self.install_client(endpoint)
        with patch.object(main, "_run_ocr_batch", _forbid_local):
            body = self.run_async(self.ocr(source))
        self.assertEqual((body["engine"], body["processed_pages"]), ("deepseek", 1), "布置自证：这一页在线识别")
        self.assertEqual(endpoint.names(), ["shard-0001-0001.pdf"])
        uploaded = multipart_parts(endpoint.requests[0])["file"][2]
        for name, needle in LAYER_LEAKS.items():
            self.assertNotIn(needle, uploaded, name)
        self.assertEqual(object_hits(uploaded, LAYER_LEAKS), [], "解压后逐对象查")
        self.assertEqual(sorted(object_hits(uploaded, LAYER_KEEPS)), sorted(LAYER_KEEPS), "不在图层里的照常带")
        self.assertEqual(layer_rows(uploaded), ["normal-freetext", "null-oc-freetext", "normal-field"], "页上只剩不在图层里的三条")
        with fitz.open(stream=uploaded, filetype="pdf") as doc:
            self.assertEqual(doc.xref_get_key(doc.pdf_catalog(), "OCProperties")[0], "null", "上传件不带图层配置")
            self.assertEqual(field_pairs(doc[0].widgets()), [("layer_group.layer_normal", LAYER_KEEPS["field-value"].decode())],
                             "页上只剩不在图层里的那个字段")

    # ── 同一份源文档上的第二次重建 ─────────────────────────────────────────────────

    def test_every_shard_carries_its_own_fields(self):
        # 分份时每份都从同一份源文档重建：第 2 份起字段不能丢（PyMuPDF 的 insert_pdf 会清空源文档表单字典里的 Fields）
        source = annotated_pdf()
        endpoint = FakeEndpoint()
        self.install_client(endpoint, shard_max_pages=1)
        with patch.object(main, "_run_ocr_batch", _forbid_local):
            body = self.run_async(self.ocr(source))
        self.assertEqual((body["engine"], body["processed_pages"]), ("deepseek", 3), "布置自证：三页全部在线")
        names = ["shard-0001-0001.pdf", "shard-0002-0002.pdf", "shard-0003-0003.pdf"]
        self.assertEqual(endpoint.names(), names, "布置自证：每页一份")
        for number, request in enumerate(endpoint.requests, start=1):
            self.assert_upload_carries_only_visible_content(source, multipart_parts(request)["file"][2], [number], names[number - 1])

    def test_a_resend_built_after_the_first_round_keeps_its_fields(self):
        # 第一轮的子 PDF 与复读页补救的单页子 PDF 都由 main._sub_pdf 从同一份文档抽：第二次调用不能丢字段
        source = annotated_pdf(text_layer_pages=(3,))
        endpoint = FakeEndpoint({
            "shard-0001-0002.pdf": reply_json({"page_count": 2, "pages": [
                {"index": 0, "text": PREFIX + REPEAT_LOOP * 3, "finish_reason": "length"},
                {"index": 1, "text": "第二页", "finish_reason": "stop"}]}),
            "page-0001.pdf": reply_page("整页重发结果", "stop"),
        })
        self.install_client(endpoint)
        with patch.object(main, "_run_ocr_batch", _forbid_local), self.assertLogs("main", level="INFO"):
            body = self.run_async(self.ocr(source))
        self.assertEqual([p["source"] for p in body["pages"]], ["ocr", "ocr", "text-layer"], "布置自证：第 1、2 页在线")
        self.assertEqual(body["pages"][0]["text"], "整页重发结果", "布置自证：第 1 页经版面重发救回")
        self.assertEqual(endpoint.names(), ["shard-0001-0002.pdf", "page-0001.pdf"])
        shard, resend = (multipart_parts(request)["file"][2] for request in endpoint.requests)
        self.assert_upload_carries_only_visible_content(source, shard, [1, 2], "shard-0001-0002.pdf")
        self.assert_upload_carries_only_visible_content(source, resend, [1], "page-0001.pdf")

    # ── 处理失败就不上传 ─────────────────────────────────────────────────────────

    def test_nothing_is_uploaded_when_the_annotation_treatment_fails(self):
        # 处理过程中抛错：整本这条路在第一份发出去之前就抛（分份在发之前），整份文档落本机引擎
        source = annotated_pdf()
        endpoint = FakeEndpoint()
        self.install_client(endpoint)
        local = _LocalOcr()
        with patch.object(fitz.Document, "xref_set_key", side_effect=RuntimeError("改写对象失败")), \
                patch.object(main, "_run_ocr_batch", local), self.assertLogs("main", level="ERROR") as logs:
            body = self.run_async(self.ocr(source))
        self.assertEqual(endpoint.requests, [], "一个请求都不发")
        self.assertEqual(local.calls, [(3, "scan.pdf p1-3(3页OCR)/3")], "整份文档走现有本机路径")
        self.assertEqual((body["engine"], body["processed_pages"]), ("local", 3))
        self.assertEqual(len(logs.output), 1)
        self.assertIn("RuntimeError", logs.output[0])

    def test_nothing_is_uploaded_when_the_image_treatment_fails(self):
        # 图片流的处理抛错：与注释处理抛错同一条路——分份在发之前，整本这条路在第一份发出去之前就抛，整份文档落本机引擎
        source = annotated_pdf()
        endpoint = FakeEndpoint()
        self.install_client(endpoint)
        local = _LocalOcr()
        with patch("online_ocr._strip_image_stream_metadata", side_effect=ValueError("图片处理失败")), \
                patch.object(main, "_run_ocr_batch", local), self.assertLogs("main", level="ERROR") as logs:
            body = self.run_async(self.ocr(source))
        self.assertEqual(endpoint.requests, [], "一个请求都不发")
        self.assertEqual(local.calls, [(3, "scan.pdf p1-3(3页OCR)/3")], "整份文档走现有本机路径")
        self.assertEqual((body["engine"], body["processed_pages"]), ("local", 3))
        self.assertEqual(len(logs.output), 1)
        self.assertIn("ValueError", logs.output[0])

    def test_nothing_is_uploaded_when_a_field_type_cannot_be_read(self):
        # 签名域的类型读不出来：就不知道 /V 是不是签名值，处理抛错——一个请求都不发，整份文档落本机引擎。/FT 写成间接引用
        # 而所指对象读不出来（自己带的、上级字段的；读不出来、从未定义）；没有 /FT、/FT 所指是空对象或不是名字，字段却
        # 带着签名字典或签名流（含沿 /Parent 继承的），各一种
        endpoint = FakeEndpoint()
        self.install_client(endpoint)
        local = _LocalOcr()
        sources = [(f"间接引用 {own_type} {state}", signature_type_pdf(own_type, state))
                   for own_type, state in ((True, "unloadable"), (True, "undefined"), (False, "unloadable"), (False, "undefined"))]
        sources += [(f"读不出名字 {case}", untyped_signature_pdf(case))
                    for case in ("absent", "null-object", "not-a-name", "stream", "inherited")]
        sources += [(f"间接引用 {own_type} 读不出来、没有签名值", signature_type_pdf(own_type, "unloadable", signature_value=False))
                    for own_type in (True, False)]
        with quiet_mupdf(), patch.object(main, "_run_ocr_batch", local), self.assertLogs("main", level="ERROR") as logs:
            for label, source in sources:
                with self.subTest(source=label):
                    sent, recognized = len(endpoint.requests), len(local.calls)
                    body = self.run_async(self.ocr(source))
                    self.assertEqual(len(endpoint.requests) - sent, 0, "一个请求都不发")
                    self.assertEqual(len(local.calls) - recognized, 1, "整份文档走现有本机路径")
                    self.assertEqual((body["engine"], body["processed_pages"]), ("local", 1))
                    self.assertEqual([p["text"] for p in body["pages"]], ["LOCAL-0"])
        self.assertEqual(len(logs.output), len(sources), "每一份各记一条 ERROR")
        for line in logs.output:  # 所指对象打不开的是 MuPDF 的 RuntimeError，其余是这里抛的 ValueError
            self.assertRegex(line, r"(RuntimeError|ValueError): ")

    def test_a_remediation_upload_that_cannot_be_treated_is_never_sent(self):
        # 复读页补救里处理那份单页子 PDF 失败：这一份不发给端点。异常在补救开始之前就上抛（它发生在给
        # remediate_length_page 准备参数的时候，不在某一页的补救协程里），整份文档落本机引擎——与其它未预期异常同口径
        source = annotated_pdf()
        original = fitz.Document.xref_set_key

        def broken_on_single_page_documents(doc, xref, key, value):
            if doc.page_count == 1:  # 复读页补救的单页子 PDF；第一轮的那一份是三页，照常处理
                raise RuntimeError("改写对象失败")
            return original(doc, xref, key, value)

        endpoint = FakeEndpoint({
            "shard-0001-0003.pdf": reply_json({"page_count": 3, "pages": [
                {"index": 0, "text": PREFIX + REPEAT_LOOP * 3, "finish_reason": "length"},
                {"index": 1, "text": "第二页", "finish_reason": "stop"},
                {"index": 2, "text": "第三页", "finish_reason": "stop"}]}),
            "page-0001.pdf": reply_page("整页重发结果", "stop"),
        })
        self.install_client(endpoint)
        local = _LocalOcr()
        with patch.object(fitz.Document, "xref_set_key", broken_on_single_page_documents), \
                patch.object(main, "_run_ocr_batch", local), self.assertLogs("main", level="ERROR") as logs:
            body = self.run_async(self.ocr(source))
        self.assertEqual(endpoint.names(), ["shard-0001-0003.pdf"], "补救的那一份没有发出去")
        self.assertEqual(local.calls, [(3, "scan.pdf p1-3(3页OCR)/3")], "整份文档走现有本机路径")
        self.assertEqual([p["text"] for p in body["pages"]], ["LOCAL-0", "LOCAL-1", "LOCAL-2"])
        self.assertEqual((body["engine"], body["processed_pages"]), ("local", 3))
        self.assertEqual(len(logs.output), 1)
        self.assertIn("RuntimeError", logs.output[0])


class OnlineHttpWiringTest(_OnlineTestCase):
    """经真实表单解析走一遍 /ocr：engine 表单参数的缺省与取值、非 PDF 请求忽略该参数。"""

    def post(self, data=None, filename="scan.pdf", content=None, content_type="application/pdf", single=None):
        """经真实的 multipart 表单解析 POST /ocr（不触发 startup：不加载本机引擎）。"""
        local = _LocalOcr()
        with patch.object(main, "_run_ocr_batch", local), patch.object(main, "_run_ocr_single", single or _forbid_single):
            response = TestClient(main.app).post("/ocr", files={"file": (filename, content, content_type)},
                                                 data=data or {})
        return response, local

    def test_engine_form_field_defaults_to_auto_over_http(self):
        self.enable_online()
        endpoint = FakeEndpoint()
        self.install_client(endpoint)
        response, local = self.post(content=marker_pdf(2))  # 不带 engine 字段
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["engine"], "deepseek")
        self.assertEqual(endpoint.names(), ["shard-0001-0002.pdf"])
        self.assertEqual(local.calls, [])

    def test_engine_form_field_rejects_unknown_value_over_http(self):
        local = None
        for value in ("fast", "Auto"):
            with self.subTest(engine=value):
                response, local = self.post(data={"engine": value}, content=marker_pdf(2))
                self.assertEqual((response.status_code, response.json()), (400, {"detail": "Invalid engine"}))
        self.assertEqual(local.calls, [])

    def test_image_request_ignores_engine_param(self):
        self.enable_online()
        endpoint = FakeEndpoint()
        client = self.install_client(endpoint)
        png = io.BytesIO()
        Image.new("RGB", (8, 8), "white").save(png, "PNG")
        seen = []

        async def fake_single(img):
            seen.append(img.size)
            return "图片文字"

        for value in ("local", "fast"):
            with self.subTest(engine=value):
                response, local = self.post(data={"engine": value}, filename="id.png",
                                            content=png.getvalue(), content_type="image/png", single=fake_single)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(local.calls, [])
                self.assertEqual(response.json(), {"text": "图片文字", "page_count": 1, "processed_pages": 1,
                                                   "pages": [{"page": 1, "text": "图片文字", "source": "ocr",
                                                              "engine": "local"}]})
        self.assertEqual(seen, [(8, 8), (8, 8)])
        self.assertEqual(endpoint.requests, [])
        self.assertEqual((client.state.level, client.state.last_failure_at), ("full", None))

    def test_source_and_doc_name_arrive_through_the_real_form(self):
        self.disable_online()
        with self.assertLogs("main", level="INFO") as logs:
            response, _local = self.post(
                data={"source": "知识库\t解析", "doc_name": "C:\\dir\\采购文件.pdf"},
                filename="document.pdf",
                content=marker_pdf(2),
            )
        self.assertEqual(response.status_code, 200)
        starts = [m for line in logs.output for m in [line.partition(":main:")[2]] if "识别开始" in m]
        self.assertEqual(len(starts), 1)
        self.assertIn("来自 testclient｜", starts[0])
        self.assertIn("来源 知识库解析｜", starts[0])
        self.assertIn("文件 采购文件.pdf（上传名 document.pdf）｜", starts[0])


class RequestVolumeTest(_OnlineTestCase):
    """默认级别下一次干净在线请求只出三行且无 200 OK；DEBUG 下明细回来。"""

    def test_default_level_shows_three_lines_and_no_200_ok(self):
        self.enable_online()
        self.install_client(FakeEndpoint())
        self.patch_main("_run_ocr_batch", _LocalOcr())
        try:
            reqlog.set_level(logging.INFO)
            with root_lines("main", "online_ocr") as out:
                self.run_async(self.ocr(marker_pdf(2), source="采购文件审查", doc_name="a.pdf"))
            lines = messages(out)
            tagged = [line for line in lines if "[#" in line]
            self.assertEqual(len(tagged), 3, lines)
            self.assertIn("识别开始｜", tagged[0])
            self.assertIn("[online-ocr] batch shards=", tagged[1])
            self.assertIn(" 识别完成｜a.pdf｜", tagged[2])
            nums = [re.search(r"\[#(\d+)\]", line).group(1) for line in tagged]
            self.assertEqual(len(set(nums)), 1, tagged)
            self.assertNotIn("200 OK", "\n".join(lines))
        finally:
            reqlog.set_level(logging.INFO)

    def test_debug_level_brings_the_details_back(self):
        self.enable_online()
        self.install_client(FakeEndpoint())
        self.patch_main("_run_ocr_batch", _LocalOcr())
        try:
            reqlog.set_level(logging.DEBUG)
            with root_lines("main", "online_ocr", "httpx", level=logging.DEBUG) as out:
                self.run_async(self.ocr(marker_pdf(2), source="采购文件审查", doc_name="a.pdf"))
            lines = messages(out)
            self.assertTrue(
                any(line.startswith("DEBUG:main:[#") and "[online-ocr] engine=deepseek level=" in line for line in lines),
                lines,
            )
            self.assertTrue(
                any("HTTP Request: POST " in line and "200 OK" in line for line in lines),
                lines,
            )
        finally:
            reqlog.set_level(logging.INFO)


class ProgressLogLevelTest(unittest.TestCase):
    """本机 OCR 进度行降到 DEBUG。"""

    def test_ocr_progress_lines_are_debug(self):
        from concurrent.futures import ThreadPoolExecutor
        import ocr_engine

        imgs = [Image.new("RGB", (8, 8), "white") for _ in range(12)]
        with ThreadPoolExecutor(max_workers=1) as pool, \
             patch.object(ocr_engine, "get_engine", return_value=Mock()), \
             patch.object(ocr_engine, "_ocr_single", side_effect=lambda _img: "x"), \
             patch.object(ocr_engine, "_thread_pool", pool), \
             self.assertLogs("ocr_engine", level="DEBUG") as logs:
            out = ocr_engine.ocr_images(imgs)
        self.assertEqual(out, ["x"] * 12)
        prog = [r for r in logs.records if "OCR progress" in r.getMessage()]
        self.assertEqual([r.getMessage() for r in prog], ["OCR progress: 10/12 pages", "OCR progress: 12/12 pages"])
        self.assertTrue(all(r.levelno == logging.DEBUG for r in prog))


if __name__ == "__main__":
    unittest.main()
