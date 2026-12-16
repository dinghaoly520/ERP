"""识别服务的请求级日志：请求号、请求上下文、根 handler 前缀过滤器、开始/完成/失败行、级别与清洗。"""

from __future__ import annotations

import contextvars
from dataclasses import dataclass, field
import hashlib
import itertools
import logging
import os
import time
import unicodedata
from typing import Optional

from fastapi import HTTPException

SOURCE_MAX_CHARS = 40
DOC_NAME_MAX_CHARS = 80
REASON_MAX_CHARS = 200
_PAGE_RANGE_MAX_CHARS = 40
_CLIENT_MAX_CHARS = 64

_VALID_LEVELS = {
    "DEBUG": logging.DEBUG,
    "INFO": logging.INFO,
    "WARNING": logging.WARNING,
    "ERROR": logging.ERROR,
}


@dataclass
class RequestLog:
    no: int
    source: str
    doc_name: str
    upload_name: str
    client: str
    page_range: str
    route: str
    started: float = field(default_factory=time.monotonic)
    done: bool = False


_current: contextvars.ContextVar[Optional[RequestLog]] = contextvars.ContextVar("ocr_reqlog", default=None)
_counter = itertools.count(1)
_level_warned = False
_installed = False


def _logger() -> logging.Logger:
    return logging.getLogger("main")


def _strip_control(text: str) -> str:
    return "".join(ch for ch in text if not unicodedata.category(ch).startswith("C"))


def log_safe(value: str, limit: int) -> str:
    """只留文件名部分（按 / 与 \\ 取最后一段），去掉 Unicode C* 字符与首尾空白，超长截断加「…」。"""
    if not value:
        return ""
    s = str(value).replace("\\", "/").rsplit("/", 1)[-1]
    s = _strip_control(s).strip()
    if limit > 0 and len(s) > limit:
        return s[:limit] + "…"
    return s


def _sanitize_reason(detail: object) -> str:
    # 先把换行/制表符等空白折成单个空格，再去其余控制字符，避免多行报错把日志拆行
    collapsed = " ".join(str(detail).split())
    cleaned = _strip_control(collapsed).strip()
    if len(cleaned) > REASON_MAX_CHARS:
        return cleaned[:REASON_MAX_CHARS] + "…"
    return cleaned


def fingerprint_of(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()[:8]


def route_label(*, is_pdf: bool, engine: str, health: dict, opendataloader: bool = False) -> str:
    if opendataloader:
        return "本机"
    if not is_pdf:
        return "本机（图片）"
    if engine == "local":
        return "本机（调用方指定）"
    if not health.get("enabled"):
        return "本机（在线未启用）"
    concurrency = health.get("concurrency", 0)
    if concurrency <= 0:
        return "本机（在线暂不可用）"
    return f"在线（{concurrency} 路）"


def resolve_level(raw: Optional[str]) -> int:
    global _level_warned
    if raw is None or not str(raw).strip():
        return logging.INFO
    key = str(raw).strip().upper()
    if key in _VALID_LEVELS:
        return _VALID_LEVELS[key]
    if not _level_warned:
        _level_warned = True
        _logger().warning("OCR_LOG_LEVEL=%r 无效，回落默认 INFO", raw)
    return logging.INFO


def set_level(level: int) -> None:
    logging.getLogger().setLevel(level)
    logging.getLogger("httpx").setLevel(logging.INFO if level <= logging.DEBUG else logging.WARNING)


class _RequestPrefix(logging.Filter):
    """给当前请求上下文内经根 handler 输出的日志加上 [#0001] 前缀。"""

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            req = _current.get()
            if req is not None and isinstance(record.msg, str):
                tag = f"[#{req.no:04d}] "
                if getattr(record, "ocr_request_no", None) != req.no:
                    record.msg = tag + record.msg
                    record.ocr_request_no = req.no
        except Exception:
            pass
        return True


def install() -> None:
    global _installed
    set_level(resolve_level(os.environ.get("OCR_LOG_LEVEL")))
    if not _installed:
        _installed = True
        flt = _RequestPrefix()
        for handler in logging.getLogger().handlers:
            handler.addFilter(flt)


def current() -> Optional[RequestLog]:
    return _current.get()


def open(
    *,
    source: str,
    doc_name: str,
    upload_name: str,
    client: str,
    page_range: Optional[str],
    route: str,
) -> contextvars.Token:
    clean_upload = log_safe(upload_name or "unknown", DOC_NAME_MAX_CHARS) or "unknown"
    clean_doc = log_safe(doc_name or "", DOC_NAME_MAX_CHARS)
    req = RequestLog(
        no=next(_counter),
        source=log_safe(source or "", SOURCE_MAX_CHARS) or "未注明",
        doc_name=clean_doc or clean_upload,
        upload_name=clean_upload,
        client=log_safe(client or "", _CLIENT_MAX_CHARS) or "?",
        page_range=log_safe(page_range or "", _PAGE_RANGE_MAX_CHARS),
        route=route,
    )
    return _current.set(req)


def _file_segment(req: RequestLog, *, with_upload: bool) -> str:
    if with_upload and req.doc_name and req.doc_name != req.upload_name:
        return f"{req.doc_name}（上传名 {req.upload_name}）"
    return req.doc_name or req.upload_name


def start(*, size: int, fingerprint: str) -> None:
    try:
        req = _current.get()
        if req is None:
            return
        size_mb = size / (1024 * 1024)
        range_seg = req.page_range or "整份"
        _logger().info(
            "识别开始｜来源 %s｜来自 %s｜文件 %s｜%.1f MB｜指纹 %s｜范围 %s｜方式 %s",
            req.source,
            req.client,
            _file_segment(req, with_upload=True),
            size_mb,
            fingerprint,
            range_seg,
            req.route,
        )
    except Exception:
        pass


def count_local_pages(pages: list[dict]) -> tuple[int, int, int]:
    text_layer = 0
    local = 0
    blank = 0
    for page in pages:
        if page.get("source") == "text-layer":
            text_layer += 1
        elif (page.get("text") or "").strip():
            local += 1
        else:
            blank += 1
    return text_layer, local, blank


def done_pdf(
    *,
    total: int,
    processed: int,
    chars: int,
    online: int = 0,
    local: int = 0,
    blank: int = 0,
    repeat: int = 0,
    attention: int = 0,
    text_layer: int = 0,
) -> None:
    try:
        req = _current.get()
        if req is None:
            return
        if req.page_range:
            page_seg = f"第 {req.page_range} / {total} 页"
        elif processed < total:
            page_seg = f"第 1-{processed} / {total} 页"
        else:
            page_seg = f"共 {total} 页"

        parts = ["识别完成", _file_segment(req, with_upload=False), page_seg]
        if text_layer > 0:
            parts.append(f"文字层 {text_layer} 页")
        if online + local + blank > 0:
            parts.append(f"在线 {online} 页·本机 {local} 页·空白 {blank} 页")
        if repeat > 0:
            parts.append(f"复读补救 {repeat} 页")
        if attention > 0:
            parts.append(f"需对照原件 {attention} 页")
        parts.append(f"{chars} 字")
        parts.append(f"{time.monotonic() - req.started:.1f} 秒")
        _logger().info("｜".join(parts))
        req.done = True
    except Exception:
        pass


def done_count_only(*, total: int) -> None:
    try:
        req = _current.get()
        if req is None:
            return
        elapsed = time.monotonic() - req.started
        _logger().info(
            "识别完成｜%s｜只数页数｜共 %d 页｜%.1f 秒",
            _file_segment(req, with_upload=False),
            total,
            elapsed,
        )
        req.done = True
    except Exception:
        pass


def done_image(*, chars: int) -> None:
    try:
        req = _current.get()
        if req is None:
            return
        elapsed = time.monotonic() - req.started
        _logger().info(
            "识别完成｜%s｜图片 1 张｜本机｜%d 字｜%.1f 秒",
            _file_segment(req, with_upload=False),
            chars,
            elapsed,
        )
        req.done = True
    except Exception:
        pass


def fail(exc: BaseException, *, upload_name: str = "", empty: bool = False) -> None:
    try:
        if not isinstance(exc, Exception):
            # CancelledError 等非 Exception（BaseException）不打失败行
            return
        req = _current.get()
        if req is not None:
            if req.done:
                return
            file_seg = _file_segment(req, with_upload=False)
            range_seg = req.page_range or "整份"
        else:
            base = log_safe(upload_name or "unknown", DOC_NAME_MAX_CHARS) or "unknown"
            file_seg = f"{base}（空文件）" if empty else base
            range_seg = "整份"

        if isinstance(exc, HTTPException):
            reason = _sanitize_reason(exc.detail)
            _logger().warning(
                "识别失败｜%s｜范围 %s｜HTTP %d｜原因 %s",
                file_seg,
                range_seg,
                exc.status_code,
                reason,
            )
        else:
            _logger().error(
                "识别失败｜%s｜范围 %s｜未预期异常 %s",
                file_seg,
                range_seg,
                type(exc).__name__,
                exc_info=exc,
            )
    except Exception:
        pass


def close(token: Optional[contextvars.Token]) -> None:
    if token is not None:
        _current.reset(token)
