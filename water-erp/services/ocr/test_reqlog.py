import asyncio
import contextlib
import hashlib
import io
import itertools
import logging
import os
import unittest
from unittest.mock import patch

from fastapi import HTTPException

import main  # 保证与进程内一致：logging.basicConfig 的根 handler 在
import reqlog


@contextlib.contextmanager
def root_lines(*names: str, level: int = logging.INFO):
    """抓根 handler 真正打出来的行（请求号前缀是根 handler 上的过滤器加的，assertLogs 抓不到）。
    names 是这期间要放行的 logger 名；退出时复原。"""
    root = logging.getLogger()
    saved = [(handler, handler.stream) for handler in root.handlers]
    saved_levels = {name: logging.getLogger(name).level for name in names}
    out = io.StringIO()
    for handler, _stream in saved:
        handler.stream = out
    for name in names:
        logging.getLogger(name).setLevel(level)
    try:
        yield out
    finally:
        for handler, stream in saved:
            handler.stream = stream
        for name, old in saved_levels.items():
            logging.getLogger(name).setLevel(old)


def messages(out: io.StringIO) -> list:
    """root_lines 抓到的行，原样（含「级别:logger 名:」前缀）。"""
    return out.getvalue().splitlines()


class ReqLogTest(unittest.TestCase):
    def setUp(self):
        reqlog.install()
        p1 = patch.object(reqlog, "_counter", itertools.count(1))
        p2 = patch.object(reqlog, "_level_warned", False)
        p1.start()
        p2.start()
        self.addCleanup(p1.stop)
        self.addCleanup(p2.stop)

    def test_log_safe_keeps_only_the_file_name_without_control_chars(self):
        self.assertEqual(reqlog.log_safe("C:\\dir\\投标 文件.pdf", 80), "投标 文件.pdf")
        self.assertEqual(reqlog.log_safe("/a/b/扫描件.pdf", 80), "扫描件.pdf")
        self.assertEqual(reqlog.log_safe("a\tb\nc\u200bd\re", 80), "abcde")
        self.assertEqual(reqlog.log_safe("x" * 100, 80), "x" * 80 + "…")
        self.assertEqual(reqlog.log_safe("", 80), "")

    def test_fingerprint_is_the_first_8_hex_of_sha256(self):
        self.assertEqual(reqlog.fingerprint_of(b""), "e3b0c442")
        self.assertEqual(
            reqlog.fingerprint_of(b"abc"),
            hashlib.sha256(b"abc").hexdigest()[:8],
        )

    def test_route_label(self):
        on = {"enabled": True, "level": "full", "concurrency": 12}
        down = {"enabled": True, "level": "local", "concurrency": 0}
        off = {"enabled": False, "level": "full", "concurrency": 12}
        cases = [
            (dict(is_pdf=False, engine="auto", health=on), "本机（图片）"),
            (dict(is_pdf=True, engine="local", health=on), "本机（调用方指定）"),
            (dict(is_pdf=True, engine="auto", health=off), "本机（在线未启用）"),
            (dict(is_pdf=True, engine="auto", health=down), "本机（在线暂不可用）"),
            (dict(is_pdf=True, engine="auto", health=on), "在线（12 路）"),
            (dict(is_pdf=True, engine="auto", health=on, opendataloader=True), "本机"),
        ]
        for kwargs, expected in cases:
            with self.subTest(kwargs=kwargs):
                self.assertEqual(reqlog.route_label(**kwargs), expected)

    def test_resolve_level_and_an_invalid_value_warns_once(self):
        self.assertEqual(reqlog.resolve_level("DEBUG"), logging.DEBUG)
        self.assertEqual(reqlog.resolve_level("debug"), logging.DEBUG)
        self.assertEqual(reqlog.resolve_level("Warning"), logging.WARNING)
        self.assertEqual(reqlog.resolve_level(""), logging.INFO)
        self.assertEqual(reqlog.resolve_level(None), logging.INFO)
        with self.assertLogs("main", level="WARNING") as logs:
            self.assertEqual(reqlog.resolve_level("errror"), logging.INFO)
            self.assertEqual(reqlog.resolve_level("errror"), logging.INFO)
        warn_lines = [line for line in logs.output if "OCR_LOG_LEVEL" in line]
        self.assertEqual(len(warn_lines), 1)

    def test_start_line_segments(self):
        content = b"\x00" * (1024 * 1024)
        fp = reqlog.fingerprint_of(content)
        with root_lines("main") as out:
            token = reqlog.open(
                source="采购文件审查",
                doc_name="/x/PDF合并.pdf",
                upload_name="document.pdf",
                client="172.19.0.6",
                page_range="1-200",
                route="在线（12 路）",
            )
            try:
                reqlog.start(size=len(content), fingerprint=fp)
            finally:
                reqlog.close(token)
        self.assertEqual(
            messages(out),
            [
                f"INFO:main:[#0001] 识别开始｜来源 采购文件审查｜来自 172.19.0.6｜"
                f"文件 PDF合并.pdf（上传名 document.pdf）｜1.0 MB｜指纹 {fp}｜范围 1-200｜方式 在线（12 路）"
            ],
        )

        # 三种缺省：来源空、client 空、doc_name 与上传名相同且 page_range 空
        with root_lines("main") as out:
            token = reqlog.open(
                source="",
                doc_name="scan.pdf",
                upload_name="scan.pdf",
                client="",
                page_range="",
                route="本机（在线未启用）",
            )
            try:
                reqlog.start(size=0, fingerprint="e3b0c442")
            finally:
                reqlog.close(token)
        self.assertEqual(
            messages(out),
            [
                "INFO:main:[#0002] 识别开始｜来源 未注明｜来自 ?｜文件 scan.pdf｜"
                "0.0 MB｜指纹 e3b0c442｜范围 整份｜方式 本机（在线未启用）"
            ],
        )

    def test_done_lines(self):
        cases = [
            (
                dict(doc_name="PDF合并.pdf", upload_name="document.pdf", page_range="1-200"),
                164.7,
                lambda: reqlog.done_pdf(total=955, processed=200, chars=41230, online=200, repeat=12, attention=1),
                "INFO:main:[#0001] 识别完成｜PDF合并.pdf｜第 1-200 / 955 页｜"
                "在线 200 页·本机 0 页·空白 0 页｜复读补救 12 页｜需对照原件 1 页｜41230 字｜164.7 秒",
            ),
            (
                dict(doc_name="a.pdf", upload_name="a.pdf", page_range=""),
                0.0,
                lambda: reqlog.done_pdf(total=4, processed=4, chars=8210, text_layer=4),
                "INFO:main:[#0001] 识别完成｜a.pdf｜共 4 页｜文字层 4 页｜8210 字｜0.0 秒",
            ),
            (
                dict(doc_name="PDF合并.pdf", upload_name="document.pdf", page_range=""),
                0.0,
                lambda: reqlog.done_pdf(total=955, processed=200, chars=100, local=200),
                "INFO:main:[#0001] 识别完成｜PDF合并.pdf｜第 1-200 / 955 页｜"
                "在线 0 页·本机 200 页·空白 0 页｜100 字｜0.0 秒",
            ),
            (
                dict(doc_name="PDF合并.pdf", upload_name="document.pdf", page_range=""),
                0.0,
                lambda: reqlog.done_pdf(total=3, processed=3, chars=100),
                "INFO:main:[#0001] 识别完成｜PDF合并.pdf｜共 3 页｜100 字｜0.0 秒",
            ),
            (
                dict(doc_name="PDF合并.pdf", upload_name="document.pdf", page_range=""),
                0.3,
                lambda: reqlog.done_count_only(total=955),
                "INFO:main:[#0001] 识别完成｜PDF合并.pdf｜只数页数｜共 955 页｜0.3 秒",
            ),
            (
                dict(doc_name="签名.png", upload_name="x.png", page_range=""),
                1.2,
                lambda: reqlog.done_image(chars=356),
                "INFO:main:[#0001] 识别完成｜签名.png｜图片 1 张｜本机｜356 字｜1.2 秒",
            ),
        ]
        for open_kw, elapsed, call, expected in cases:
            with self.subTest(expected=expected):
                with patch.object(reqlog, "_counter", itertools.count(1)), root_lines("main") as out:
                    token = reqlog.open(
                        source="采购文件审查",
                        client="127.0.0.1",
                        route="在线（12 路）",
                        **open_kw,
                    )
                    try:
                        reqlog.current().started -= elapsed
                        call()
                    finally:
                        reqlog.close(token)
                self.assertEqual(messages(out), [expected])

    def test_fail_lines(self):
        # HTTPException
        with root_lines("main") as out:
            token = reqlog.open(
                source="采购文件审查",
                doc_name="PDF合并.pdf",
                upload_name="document.pdf",
                client="127.0.0.1",
                page_range="1-200",
                route="在线（12 路）",
            )
            try:
                reqlog.fail(HTTPException(status_code=422, detail="PDF page range extraction failed: boom"))
            finally:
                reqlog.close(token)
        self.assertEqual(
            messages(out),
            [
                "WARNING:main:[#0001] 识别失败｜PDF合并.pdf｜范围 1-200｜HTTP 422｜"
                "原因 PDF page range extraction failed: boom"
            ],
        )

        # 多行原因折成一行，超过 200 字截断加 …
        with root_lines("main") as out:
            token = reqlog.open(
                source="",
                doc_name="PDF合并.pdf",
                upload_name="document.pdf",
                client="",
                page_range="1-200",
                route="本机",
            )
            try:
                reqlog.fail(HTTPException(status_code=422, detail="PDF page range extraction failed: line1\nline2\tend"))
            finally:
                reqlog.close(token)
        self.assertEqual(
            messages(out),
            [
                "WARNING:main:[#0002] 识别失败｜PDF合并.pdf｜范围 1-200｜HTTP 422｜"
                "原因 PDF page range extraction failed: line1 line2 end"
            ],
        )

        long_detail = "a" * 250
        with root_lines("main") as out:
            token = reqlog.open(
                source="", doc_name="a.pdf", upload_name="a.pdf", client="", page_range="", route="本机"
            )
            try:
                reqlog.fail(HTTPException(status_code=400, detail=long_detail))
            finally:
                reqlog.close(token)
        self.assertEqual(
            messages(out),
            [f"WARNING:main:[#0003] 识别失败｜a.pdf｜范围 整份｜HTTP 400｜原因 {'a' * 200}…"],
        )

        # 非 HTTPException：ERROR + 堆栈
        with root_lines("main") as out:
            token = reqlog.open(
                source="", doc_name="PDF合并.pdf", upload_name="document.pdf",
                client="", page_range="1-200", route="本机",
            )
            try:
                try:
                    raise RuntimeError("boom")
                except RuntimeError as exc:
                    reqlog.fail(exc)
            finally:
                reqlog.close(token)
        self.assertEqual(
            messages(out)[0],
            "ERROR:main:[#0004] 识别失败｜PDF合并.pdf｜范围 1-200｜未预期异常 RuntimeError",
        )
        self.assertIn("RuntimeError: boom", out.getvalue())

        # CancelledError 不打；已 done 之后再 fail 不打
        with root_lines("main") as out:
            token = reqlog.open(
                source="", doc_name="a.pdf", upload_name="a.pdf", client="", page_range="", route="本机"
            )
            try:
                reqlog.fail(asyncio.CancelledError())
            finally:
                reqlog.close(token)
        self.assertEqual(messages(out), [])

        with root_lines("main") as out:
            token = reqlog.open(
                source="", doc_name="a.pdf", upload_name="a.pdf", client="", page_range="", route="本机"
            )
            try:
                reqlog.done_pdf(total=1, processed=1, chars=1, text_layer=1)
                before = len(messages(out))
                reqlog.fail(HTTPException(status_code=400, detail="x"))
                after = len(messages(out))
            finally:
                reqlog.close(token)
        self.assertEqual(before, 1)
        self.assertEqual(after, 1)

        # 没有打开的请求（如空文件）
        with root_lines("main") as out:
            reqlog.fail(HTTPException(status_code=400, detail="Empty file"), upload_name="scan.pdf", empty=True)
        self.assertEqual(
            messages(out),
            ["WARNING:main:识别失败｜scan.pdf（空文件）｜范围 整份｜HTTP 400｜原因 Empty file"],
        )

    def test_lines_inside_a_request_carry_its_number_and_outside_do_not(self):
        log = logging.getLogger("online_ocr")
        with root_lines("online_ocr") as out:
            log.info("before")
            token = reqlog.open(
                source="", doc_name="a.pdf", upload_name="a.pdf", client="", page_range="", route="本机"
            )
            try:
                log.info("inside %s", "x")
            finally:
                reqlog.close(token)
            log.info("after")
        self.assertEqual(
            messages(out),
            [
                "INFO:online_ocr:before",
                "INFO:online_ocr:[#0001] inside x",
                "INFO:online_ocr:after",
            ],
        )

    def test_a_record_passing_two_root_handlers_is_tagged_once(self):
        root = logging.getLogger()
        extra_out = io.StringIO()
        extra_handler = logging.StreamHandler(extra_out)
        extra_handler.setFormatter(logging.Formatter("%(levelname)s:%(name)s:%(message)s"))
        extra_handler.addFilter(reqlog._RequestPrefix())
        with root_lines("online_ocr") as out:
            root.addHandler(extra_handler)
            self.addCleanup(root.removeHandler, extra_handler)
            token = reqlog.open(
                source="", doc_name="a.pdf", upload_name="a.pdf", client="", page_range="", route="本机"
            )
            try:
                logging.getLogger("online_ocr").info("once")
            finally:
                reqlog.close(token)
        self.assertEqual(messages(out), ["INFO:online_ocr:[#0001] once"])
        self.assertEqual(messages(extra_out), ["INFO:online_ocr:[#0001] once"])

    def test_default_level_hides_httpx_and_debug_restores_it(self):
        try:
            reqlog.set_level(logging.INFO)
            self.assertEqual(
                (logging.getLogger().level, logging.getLogger("httpx").level),
                (logging.INFO, logging.WARNING),
            )
            reqlog.set_level(logging.DEBUG)
            self.assertEqual(
                (logging.getLogger().level, logging.getLogger("httpx").level),
                (logging.DEBUG, logging.INFO),
            )
            with patch.dict(os.environ, {"OCR_LOG_LEVEL": "DEBUG"}):
                reqlog.install()
                self.assertEqual(logging.getLogger().level, logging.DEBUG)
            with patch.dict(os.environ, {}, clear=False):
                os.environ.pop("OCR_LOG_LEVEL", None)
                reqlog.install()
                self.assertEqual(logging.getLogger().level, logging.INFO)
        finally:
            reqlog.set_level(logging.INFO)

    def test_a_broken_request_object_never_breaks_logging(self):
        with root_lines("online_ocr", "main") as out:
            token = reqlog.open(
                source="", doc_name="a.pdf", upload_name="a.pdf", client="", page_range="", route="本机"
            )
            try:
                reqlog.current().no = object()
                logging.getLogger("online_ocr").info("still logged")
                reqlog.done_pdf(total=1, processed=1, chars=1)
                reqlog.fail(RuntimeError("x"))
            finally:
                reqlog.close(token)
        self.assertIn("INFO:online_ocr:still logged", messages(out))

    def test_count_local_pages(self):
        pages = [
            {"source": "text-layer", "text": "字"},
            {"source": "ocr", "text": " 认出 "},
            {"source": "ocr", "text": " \n"},
        ]
        self.assertEqual(reqlog.count_local_pages(pages), (1, 1, 1))


if __name__ == "__main__":
    unittest.main()
