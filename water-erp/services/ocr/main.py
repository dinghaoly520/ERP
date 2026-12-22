import asyncio
import io
import logging
import math
import os
import time
from typing import Optional
from urllib.parse import urlsplit

import numpy as np
import pymupdf as fitz
from seal_detect import detect_seals as _seal_detect  # PyMuPDF：新导入名（1.24.3 起有）；本文件其余处仍写 fitz.

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse
from PIL import Image

from online_ocr import RescueBudget
from ocr_engine import (
    ENGINE_NAME,
    NUM_WORKERS,
    OCR_INTRA_THREADS,
    OCR_INTER_THREADS,
    _resolve_int_env,
    detect_page_rotation,
    get_engine,
    get_pdf_parser,
    get_hybrid_pool,
    ocr_image,
    ocr_images,
    start_hybrid_pool,
    stop_hybrid_server,
)
from online_ocr import (
    DEFAULT_DEGRADED_CONCURRENCY,
    DEFAULT_FULL_CONCURRENCY,
    DEFAULT_RECOVER_MS,
    DEFAULT_SHARD_MAX_MB,
    DEFAULT_SHARD_MAX_PAGES,
    OnlineOcrClient,
    build_upload_pdf,
    remediate_length_page,
)
from page_image import binarize, red_channel, remove_red, rotate_cw
import reqlog
from text_fusion import fuse_lines

logger = logging.getLogger(__name__)
logging.basicConfig(level=logging.INFO)
reqlog.install()

app = FastAPI(title="OCR Service", version="1.4.2")


# ── 访问日志：成功的健康探测与成功的识别请求不记（2026-12-11）──────────────────────────────
# uvicorn 每个请求打一行访问日志。/health 有两路常客（容器健康检查与接口侧探测）；
# POST /ocr 成功的请求现已由「识别完成」行接替，访问行只是重复；没进处理函数就失败的（422/413 等）不是 2xx，照记。
# 挂在 uvicorn.access 这个 logger 上、不挂在 handler 上——uvicorn 启动时按自己的配置重建 handler，logger 上的
# 过滤器不受影响；开发链 start.sh 与镜像 CMD 走的都是这一份。不加配置项。
class _SkipSuccessfulRoutineRequests(logging.Filter):
    """uvicorn 的访问行按 '%s - "%s %s HTTP/%s" %d' 打，参数依次是客户端、方法、路径、HTTP 版本、状态码。

    GET /health 且 2xx、POST /ocr 且 2xx 不记；其余照记——参数形状对不上的也照记（宁可多记，不漏记）。
    """

    def filter(self, record: logging.LogRecord) -> bool:
        args = record.args
        if not isinstance(args, tuple) or len(args) != 5:
            return True
        _, method, path, _, status = args
        routine = (method == "GET" and path == "/health") or (method == "POST" and path == "/ocr")
        return not (routine and isinstance(status, int) and 200 <= status < 300)


logging.getLogger("uvicorn.access").addFilter(_SkipSuccessfulRoutineRequests())

# OCR 是 CPU 密集同步操作：必须在 executor 里跑并加锁串行化——
# ① 事件循环不再被阻塞（/health 永远可用，可区分"在处理"与"挂死"）；
# ② 同一时刻至多一个 OCR 批次，避免跨请求 OMP/GIL 过度争用与内存叠加。
_ocr_lock = asyncio.Lock()
_busy = {"active": False, "since": 0.0, "detail": ""}
# 分页渲染块大小：渲染→OCR→释放，避免整本 PDF 的像素图常驻内存（191 页原需数 GB）
OCR_CHUNK_PAGES = _resolve_int_env(os.environ, "OCR_CHUNK_PAGES", 16, minimum=1)
# 服务端表单默认（客户端显式传参可覆盖）：低配机可经 env 降档
DEFAULT_DPI = _resolve_int_env(os.environ, "OCR_DEFAULT_DPI", 150)
DEFAULT_MAX_PAGES = _resolve_int_env(os.environ, "OCR_MAX_PAGES_DEFAULT", 200, minimum=1)
# 文字层快速路径阈值：页内嵌文字层字符数达此值则直接取文本免 OCR（0=禁用恒走 OCR）
TEXT_LAYER_MIN_CHARS = _resolve_int_env(os.environ, "OCR_TEXT_LAYER_MIN_CHARS", 100)
# 快速路径图像覆盖率护栏：页内嵌位图 bbox 面积占比超此值 → 该页回退 OCR
# （数字标书页里嵌的扫描证书/证照是真实场景；logo 级小图不受影响）
TEXT_LAYER_MAX_IMAGE_RATIO = 0.10

# ── 难页：复读页在线怎么重发都复读的那些页（红章压字的证书、横着扫的证照、小字密排的截图）──────────
# 来历与实验数据见 ARCHITECTURE.md「难页补救」一节；改这几个数后跑 ocr_quality_check.py。
# 判页面朝向用的小图：够看出字行是横是竖就行
ORIENTATION_PROBE_DPI = 72
ORIENTATION_PROBE_MAX_SIDE = 1100
# 难页本机多路里三路用的分辨率（原样、去红章两路沿用请求的 dpi，当底稿与它最接近的对照）
HARD_PASS_DPI = 300
# 这三张高分辨率图的整页像素数上限（A4 按 300 DPI 约 870 万）：更大的纸按比例降分辨率，不然一张 A2 就是 3500 万像素
HARD_PASS_MAX_PIXELS = 9_000_000
# 这些救回方式的页要请人对照原件：去红章后认的（章上的红字没有了）、只认出半页的、本机多路合并的
ATTENTION_REMEDIATION = frozenset({"strips_red", "trim", "local_multipass"})

# ── 在线识别（DeepSeek 专用 OCR 端点 /v1/tools/ocr）──────────────────────────────
# 配置全留 env、不加界面。.env 已由 ocr_engine 在导入时载入，这里直接读 os.environ；改后重启本服务生效。
# 缺省（未设开关）= 纯本机，行为与引入在线之前完全一致。在线只接在 _ocr_pdf 路径：文字层页照旧走快速路径、
# 单页图片恒走本机；在线等待期间不持 _ocr_lock（/health 的 busy 只反映本机引擎）。
ONLINE_SWITCH = os.environ.get("OCR_ONLINE_ENABLED") == "1"
ONLINE_API_KEY = (os.environ.get("DEEPSEEK_API_KEY") or "").strip()
# 端点地址须为 https：不是 https 按未启用处理（_online_blocker，R-48）——密钥随请求明文外送
ONLINE_OCR_URL = (os.environ.get("DEEPSEEK_OCR_URL") or "").strip() or "https://api.deepseek.com/v1/tools/ocr"
ONLINE_FULL_CONCURRENCY = _resolve_int_env(os.environ, "OCR_ONLINE_CONCURRENCY", DEFAULT_FULL_CONCURRENCY, minimum=1)
ONLINE_DEGRADED_CONCURRENCY = _resolve_int_env(
    os.environ, "OCR_ONLINE_CONCURRENCY_DEGRADED", DEFAULT_DEGRADED_CONCURRENCY, minimum=1)
ONLINE_SHARD_MAX_MB = _resolve_int_env(os.environ, "OCR_ONLINE_SHARD_MAX_MB", DEFAULT_SHARD_MAX_MB, minimum=1)
ONLINE_SHARD_MAX_PAGES = _resolve_int_env(os.environ, "OCR_ONLINE_SHARD_MAX_PAGES", DEFAULT_SHARD_MAX_PAGES, minimum=1)
ONLINE_RECOVER_MS = _resolve_int_env(os.environ, "OCR_ONLINE_RECOVER_MS", DEFAULT_RECOVER_MS, minimum=1)
def _resolve_seconds_env(environ, key: str, default: float) -> float:
    """env 秒数解析（可以是小数）：未设回默认；显式空串 / 非数 / 负数回默认并 warn；0 是合法值（= 不限）。"""
    raw = environ.get(key)
    if raw is None:
        return default
    try:
        value = float(raw.strip())
        if value < 0 or math.isnan(value):
            raise ValueError
    except (TypeError, ValueError):
        logger.warning("OCR env %s=%r 不是不小于 0 的秒数，回落默认 %g", key, raw, default)
        return default
    return value


# 一次请求里补救（复读页与空文本页的补救链、主批的补发一轮）最多花多少秒：过了就不再发补救请求，没救回的页落本机
# （R-30）。接口那头一批等 900 秒，超时会把整批重发——重复计费；360 + 一次读超时 240 秒之后，还留得出本机五路的时间。
# 0 = 不限
RESCUE_DEADLINE_S = _resolve_seconds_env(os.environ, "OCR_RESCUE_DEADLINE_S", 360.0)
# 在线客户端全进程只建一个：降级档位挂在它的 state 上，按请求新建会出现「A 已降到 8 路、B 仍按 12 路发」。
# 导入时不建（不联网），首次需要时才建；/health 只读不建。
_online_client: Optional[OnlineOcrClient] = None
# 进程内正在走在线路径的请求数——主批、补发一轮、复读页补救全程都算（R-14）。升档只在它为 0 时尝试。
_online_requests = 0


def _should_use_text_layer(text: str, min_chars: int) -> bool:
    """数字原生 PDF 快速路径判定：min_chars>0 且去空白后字符数达阈值。

    短文本页（水印/页眉/扫描占位）不达阈值，整页回退 OCR，不产出半截结果。
    含 U+FFFD 的乱码文字层同样拒绝——消费端（knowledge document-parser）
    依赖 OCR 修复乱码层，快速路径不得把垃圾文本当可信产出。
    """
    if min_chars <= 0:
        return False
    stripped = text.strip()
    if len(stripped) < min_chars:
        return False
    return "�" not in stripped


def _page_image_ratio(page) -> float:
    """页内嵌位图 bbox 面积占页面积比（重叠双计，保守取向：偏高则回退 OCR）。"""
    area = page.rect.get_area()
    if area <= 0:
        return 0.0
    covered = sum(
        (b[2] - b[0]) * (b[3] - b[1])
        for b in (info.get("bbox", (0, 0, 0, 0)) for info in page.get_image_info())
    )
    return covered / area


async def _run_ocr_batch(images: list, detail: str) -> list:
    loop = asyncio.get_running_loop()
    async with _ocr_lock:
        _busy.update(active=True, since=time.monotonic(), detail=detail)
        try:
            return await loop.run_in_executor(None, ocr_images, images)
        finally:
            _busy["active"] = False


async def _run_ocr_single(img) -> str:
    loop = asyncio.get_running_loop()
    async with _ocr_lock:
        _busy.update(active=True, since=time.monotonic(), detail="single image")
        try:
            return await loop.run_in_executor(None, ocr_image, img)
        finally:
            _busy["active"] = False


# ── 在线识别：启用判定、单例客户端、状态上报 ─────────────────────────────────────

def _online_blocker() -> Optional[str]:
    """在线识别未启用的原因（None = 已启用）。

    /health 的 online.enabled 与「本请求是否走在线」都只看这一处（R-15）：配置残缺时实际在识别的是本机，
    报 enabled=true 会把排障的人带偏。在线只接在 _ocr_pdf 路径——opendataloader 引擎不启用。
    端点地址必须是 https（R-48）：这把密钥是账号级密钥，明文外送的代价高于「内网 http 中继配置被拒」——
    不给回环地址例外。
    """
    if not ONLINE_SWITCH:
        return "未开启：设 OCR_ONLINE_ENABLED=1 启用"
    if not ONLINE_API_KEY:
        return "开关已开但未配置 DEEPSEEK_API_KEY"
    if ENGINE_NAME == "opendataloader":
        return "opendataloader 引擎不接在线识别"
    if not _https_endpoint():
        return "DEEPSEEK_OCR_URL 不是 https 地址"
    return None


def _https_endpoint() -> bool:
    """端点地址是不是 https；解析不了的地址同样不算。"""
    try:
        return urlsplit(ONLINE_OCR_URL).scheme == "https"
    except ValueError:
        return False


def _online_enabled() -> bool:
    return _online_blocker() is None


def _get_online_client() -> OnlineOcrClient:
    """进程内首次需要时才建，之后复用同一个（降级档位挂在它的 state 上）。"""
    global _online_client
    if _online_client is None:
        _online_client = OnlineOcrClient(
            ONLINE_API_KEY,
            ONLINE_OCR_URL,
            concurrency=ONLINE_FULL_CONCURRENCY,
            shard_max_mb=ONLINE_SHARD_MAX_MB,
            shard_max_pages=ONLINE_SHARD_MAX_PAGES,
            degraded_concurrency=ONLINE_DEGRADED_CONCURRENCY,
            recover_ms=ONLINE_RECOVER_MS,
        )
    return _online_client


def _online_health() -> dict:
    """/health 的 online 段：只读、不建客户端、无网络 I/O。

    enabled 不因降档变 False——开关是开的，只是在线此刻不可用；level/concurrency 说的是此刻的档位。
    客户端尚未创建（还没有请求走过在线）时按 full 档与配置的并发上报。
    """
    if not _online_enabled():
        return {"enabled": False, "level": "full", "concurrency": ONLINE_FULL_CONCURRENCY}
    if _online_client is None:
        return {"enabled": True, "level": "full", "concurrency": ONLINE_FULL_CONCURRENCY}
    return {
        "enabled": True,
        "level": _online_client.state.level,
        "concurrency": _online_client.state.effective_concurrency(),
    }


def _endpoint_host() -> str:
    """端点主机名（日志用）：只取主机，不带路径与查询串。"""
    try:
        return urlsplit(ONLINE_OCR_URL).hostname or "unknown"
    except ValueError:
        return "unknown"


def _log_online_status() -> None:
    """启动时打一行在线状态（启用与否、档位、并发、端点主机；不含密钥）。开关开了却启用不了 → 再打一条 WARNING。"""
    blocker = _online_blocker()
    if blocker is None:
        logger.info("OCR online status: enabled=True level=full concurrency=%d endpoint_host=%s",
                    ONLINE_FULL_CONCURRENCY, _endpoint_host())
        return
    logger.info("OCR online status: enabled=False level=full concurrency=%d endpoint_host=%s (%s)",
                ONLINE_FULL_CONCURRENCY, _endpoint_host(), blocker)
    if ONLINE_SWITCH:
        logger.warning("在线识别未启用：%s；按纯本机运行", blocker)


@app.get("/health")
async def health():
    hybrid_running = False
    workers = 0
    pool = get_hybrid_pool()
    if pool is not None:
        hybrid_running = pool.running
        workers = pool.active_workers
    payload = {
        "status": "ok",
        "engine": ENGINE_NAME,
        "hybrid": hybrid_running,
        "workers": workers,
        "busy": _busy["active"],
        # 生效配置上报（不依赖引擎 warmup；0=未限制/包默认）
        "num_workers": NUM_WORKERS,
        "intra_threads": OCR_INTRA_THREADS,
        "inter_threads": OCR_INTER_THREADS,
        "chunk_pages": OCR_CHUNK_PAGES,
        # 在线识别状态（健康页「OCR 识别服务」卡片副行的唯一数据源）
        "online": _online_health(),
    }
    if _busy["active"]:
        payload["busy_seconds"] = round(time.monotonic() - _busy["since"], 1)
        payload["busy_detail"] = _busy["detail"]
    return payload


@app.post("/seal-detect")
async def seal_detect(file: UploadFile = File(...)):
    """红戳检测（2026-12-22，合同校验证据支撑）：PDF 各页低清渲染统计红色印记，纯像素统计。"""
    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="空文件")
    try:
        result = _seal_detect(data)
    except Exception:
        raise HTTPException(status_code=400, detail="不是可渲染的 PDF")
    return result


@app.post("/ocr")
async def ocr_file(
    file: UploadFile = File(...),
    dpi: int = Form(DEFAULT_DPI),
    max_pages: int = Form(DEFAULT_MAX_PAGES),
    page_range: str = Form(None),
    engine: str = Form("auto"),
    source: str = Form(""),
    doc_name: str = Form(""),
    request: Request = None,
):
    """engine 表单参数（只对 PDF 生效，非 PDF 请求忽略）：auto=按开关与当前档位决定；local=调用方强制本机——
    在线开关开着也不联系在线服务（知识库后台解析恒用本机，后续裁定 6）。
    source 与 doc_name 仅用于日志辨识来源与文档名，不进缓存键、不影响响应。"""
    filename = file.filename or "unknown"
    content = await file.read()
    src = source if isinstance(source, str) else ""
    dname = doc_name if isinstance(doc_name, str) else ""
    prange = page_range if isinstance(page_range, str) else None

    token = None
    try:
        if not content:
            raise HTTPException(status_code=400, detail="Empty file")

        is_pdf = (
            filename.lower().endswith(".pdf")
            or file.content_type == "application/pdf"
        )
        token = reqlog.open(
            source=src,
            doc_name=dname,
            upload_name=filename,
            client=request.client.host if request is not None and request.client else "",
            page_range=prange,
            route=reqlog.route_label(
                is_pdf=is_pdf,
                engine=engine,
                health=_online_health(),
                opendataloader=ENGINE_NAME == "opendataloader",
            ),
        )
        fingerprint = await asyncio.get_running_loop().run_in_executor(None, reqlog.fingerprint_of, content)
        reqlog.start(size=len(content), fingerprint=fingerprint)

        if is_pdf:
            if engine not in ("auto", "local"):
                raise HTTPException(status_code=400, detail="Invalid engine")
            if ENGINE_NAME == "opendataloader":
                return await _parse_pdf_opendataloader(content, max_pages, prange)
            if engine == "auto" and _online_enabled():
                return await _ocr_pdf_online(content, dpi, max_pages, prange, filename)
            return await _ocr_pdf(content, dpi, max_pages, prange, filename)
        else:
            return await _ocr_image(content)
    except BaseException as exc:
        reqlog.fail(exc, upload_name=filename, empty=not content)
        raise
    finally:
        reqlog.close(token)


@app.on_event("startup")
async def _warmup():
    if ENGINE_NAME == "opendataloader":
        try:
            start_hybrid_pool()
        except Exception as e:
            logger.error(f"Failed to start hybrid pool: {e}")
        get_pdf_parser()
    else:
        get_engine()
    _log_online_status()
    logger.info(f"OCR engine warmup complete (engine={ENGINE_NAME})")


@app.on_event("shutdown")
async def _shutdown():
    stop_hybrid_server()
    if _online_client is not None:
        await _online_client.aclose()


def _extract_page_range(content: bytes, page_range: str) -> bytes:
    if not page_range:
        return content

    try:
        start_text, end_text = page_range.split('-', 1)
        start_page = int(start_text)
        end_page = int(end_text)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=f"Invalid page_range: {page_range}") from e

    try:
        doc = fitz.open(stream=content, filetype="pdf")
        total_pages = len(doc)
        if start_page < 1 or end_page < start_page or start_page > total_pages:
            doc.close()
            raise HTTPException(status_code=400, detail=f"Invalid page_range for {total_pages} pages: {page_range}")

        end_page = min(total_pages, end_page)
        new_doc = fitz.open()
        new_doc.insert_pdf(doc, from_page=start_page - 1, to_page=end_page - 1)
        doc.close()

        result = new_doc.tobytes()
        new_doc.close()

        logger.debug(f"Extracted pages {start_page}-{end_page} from {total_pages} total pages")
        return result
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Failed to extract page range: {e}")
        raise HTTPException(status_code=422, detail=f"PDF page range extraction failed: {e}") from e


def _pdf_page_count(content: bytes) -> int:
    try:
        doc = fitz.open(stream=content, filetype="pdf")
        page_count = len(doc)
        doc.close()
        return page_count
    except Exception as e:
        logger.error(f"Failed to count PDF pages: {e}")
        raise HTTPException(status_code=422, detail=f"PDF page count failed: {e}") from e


def _count_only_body(page_count: int) -> dict:
    """只数页数的空响应（max_pages=0 且无 page_range）：没有任何一页交给在线，engine 恒为 local。"""
    return {"text": "", "page_count": page_count, "processed_pages": 0, "pages": [], "engine": "local"}


def _open_pdf(content: bytes, max_pages: int):
    """打开 PDF 并按 max_pages 截断：返回 (doc, 实际要处理的页数 process_count)。调用方负责 doc.close()。"""
    try:
        doc = fitz.open(stream=content, filetype="pdf")
        total = len(doc)
    except Exception as e:
        logger.error(f"PDF to image conversion failed: {e}")
        raise HTTPException(status_code=422, detail=f"PDF conversion failed: {e}")
    process_count = total
    if max_pages and total > max_pages:
        process_count = max_pages
        logger.warning(f"Truncated PDF batch from {total} to {max_pages} pages")
    return doc, process_count


def _use_text_layer(page) -> bool:
    """页级分流：文字层可信（够长、无乱码、位图占比不超护栏）→ 直接取文本免 OCR；否则进识别（本机或在线）。"""
    return (
        _should_use_text_layer(page.get_text("text"), TEXT_LAYER_MIN_CHARS)
        and _page_image_ratio(page) <= TEXT_LAYER_MAX_IMAGE_RATIO
    )


def _text_layer_entry(page, page_number: int) -> dict:
    return {"page": page_number, "text": page.get_text("text").strip(), "source": "text-layer"}


def _render_page(page, dpi: int) -> Image.Image:
    """渲染一页为 RGB 图像（本机 OCR 的输入）。"""
    pix = page.get_pixmap(dpi=dpi)
    return Image.frombytes("RGB", [pix.width, pix.height], pix.samples)


def _sub_pdf(doc, page_numbers: list) -> bytes:
    """把文档里指定的页（1-based 文档页号，升序）按页序抽成一个子 PDF，供在线端点当作一段连续页识别。

    相邻的页并成一段。重建只经 online_ocr.build_upload_pdf——页面上看不见的注释信息在那里去掉；这份子 PDF 在复读页
    补救里会直接上传，不再经客户端重建。
    """
    runs: list = []
    for number in page_numbers:
        if runs and number == runs[-1][1] + 1:
            runs[-1][1] = number
        else:
            runs.append([number, number])
    return build_upload_pdf(doc, [(first - 1, last - 1) for first, last in runs])


def _prepare_pdf(content: bytes, max_pages: int, page_range: str = None):
    """Common PDF preparation: get page count, handle max_pages=0, extract page_range.

    Returns (page_count, content_or_none). content_or_none is None when max_pages==0
    signals an early-return page-count-only response.
    """
    original_page_count = _pdf_page_count(content)

    if max_pages == 0 and not page_range:
        return original_page_count, None

    if page_range:
        content = _extract_page_range(content, page_range)

    return original_page_count, content


async def _parse_pdf_opendataloader(
    content: bytes, max_pages: int, page_range: str = None
) -> JSONResponse:
    parser = get_pdf_parser()
    if parser is None:
        logger.warning("OpenDataLoader parser unavailable, falling back to OCR")
        return await _ocr_pdf(content, 150, max_pages, page_range)

    original_page_count, content = _prepare_pdf(content, max_pages, page_range)
    if content is None:
        reqlog.done_count_only(total=original_page_count)
        return JSONResponse(
            {
                "text": "",
                "page_count": original_page_count,
                "processed_pages": 0,
                "pages": [],
            }
        )

    # Try local parse first
    try:
        full_text, pages = parser.parse_pdf_local(content)
    except Exception as e:
        logger.error(f"OpenDataLoader local parsing failed: {e}")
        full_text, pages = "", []

    # If scanned (mostly images), retry with parallel hybrid OCR
    if _is_scanned(pages) and get_hybrid_pool() is not None:
        logger.info("Detected scanned PDF, switching to parallel hybrid OCR mode")
        try:
            full_text, pages = parser.parse_pdf_hybrid_parallel(content, num_pages=max_pages)
        except Exception as e:
            logger.error(f"OpenDataLoader parallel hybrid OCR failed: {e}")
            raise HTTPException(
                status_code=422, detail=f"Hybrid OCR failed: {e}"
            )

    if max_pages and len(pages) > max_pages:
        orig = len(pages)
        pages = pages[:max_pages]
        logger.warning(f"Truncated from {orig} to {max_pages} pages")

    reqlog.done_pdf(total=original_page_count, processed=len(pages), chars=len(full_text))
    return JSONResponse(
        {
            "text": full_text,
            "page_count": original_page_count,
            "processed_pages": len(pages),
            "pages": pages,
        }
    )


def _is_scanned(pages: list) -> bool:
    if not pages:
        return True
    img_only = sum(
        1 for p in pages
        if p["text"].strip().startswith("![image") and len(p["text"].strip()) < 200
    )
    return img_only > len(pages) * 0.5


async def _ocr_pdf(content: bytes, dpi: int, max_pages: int, page_range: str = None, filename: str = "pdf") -> JSONResponse:
    """本机路径：分块渲染 → RapidOCR（经 _run_ocr_batch，持 _ocr_lock）。engine 恒为 local。"""
    original_page_count, content = _prepare_pdf(content, max_pages, page_range)
    if content is None:
        reqlog.done_count_only(total=original_page_count)
        return JSONResponse(_count_only_body(original_page_count))

    doc, process_count = _open_pdf(content, max_pages)

    # 分块：渲染 OCR_CHUNK_PAGES 页 → OCR → 释放像素，峰值内存 ≈ 单块大小。
    # 文字层快速路径：页内嵌文字层达 TEXT_LAYER_MIN_CHARS 直接取文本免 OCR（逐页分流）。
    page_results: list[dict] = []
    try:
        for start in range(0, process_count, OCR_CHUNK_PAGES):
            end = min(start + OCR_CHUNK_PAGES, process_count)
            chunk_pages: list = [None] * (end - start)
            images = []
            ocr_local_idx = []
            for page_idx in range(start, end):
                page = doc[page_idx]
                if _use_text_layer(page):
                    chunk_pages[page_idx - start] = _text_layer_entry(page, page_idx + 1)
                else:
                    images.append(_render_page(page, dpi))
                    ocr_local_idx.append(page_idx - start)
            if images:
                # busy_detail 只报实际进 OCR 的页号段（文字层页不在内，防夸大）
                ocr_first = start + ocr_local_idx[0] + 1
                ocr_last = start + ocr_local_idx[-1] + 1
                detail = f"{filename} p{ocr_first}-{ocr_last}({len(images)}页OCR)/{process_count}"
                chunk_texts = await _run_ocr_batch(images, detail)
                for local_i, t in zip(ocr_local_idx, chunk_texts):
                    chunk_pages[local_i] = {
                        "page": start + local_i + 1,
                        "text": t,
                        "source": "ocr",
                        "engine": "local",
                    }
            page_results.extend(chunk_pages)
            del images
    finally:
        doc.close()

    pages = page_results
    text = "\n\n".join(p["text"] for p in pages)
    text_layer, local, blank = reqlog.count_local_pages(pages)
    reqlog.done_pdf(
        total=original_page_count,
        processed=len(pages),
        chars=len(text),
        text_layer=text_layer,
        local=local,
        blank=blank,
    )

    return JSONResponse(
        {
            "text": text,
            "page_count": original_page_count,
            "processed_pages": len(pages),
            "pages": pages,
            "engine": "local",
        }
    )


# ── 在线识别编排（engine="auto"、PDF、非 opendataloader 路径）────────────────────
#
# 页号约定：doc_page = 文档内 1-based 页号；端点回的页号是「子 PDF 内的序号 + page_offset」——待识别页不连续时
# 二者不相等，一律经有序页表（sent）映射回去。全程不持 _ocr_lock；只有本机补识别（缺页一批、难页多路一批）经
# _run_ocr_batch。PyMuPDF 调用都在事件循环线程上同步做（本服务一贯如此，PyMuPDF 非线程安全）。
#
# 页上的来源标记（都是可选字段，老客户端不受影响；下游 AI 辅助评标据此请人对照原件）：
#   engine      deepseek / local——这一页最终是谁认出来的（文字层页、空白页没有）；
#   remediation 走过补救的页，最后起作用的那一步：rich_layout / png / upright / strips / strips_red / trim /
#               local_multipass；
#   attention   true——要请人对照原件的页（ATTENTION_REMEDIATION 里的那几种）。


async def _ocr_pdf_online(content: bytes, dpi: int, max_pages: int, page_range: str, filename: str) -> JSONResponse:
    """在线主路径的入口：升档尝试、档位闸、未预期异常的整份回落都在这里。"""
    global _online_requests
    try:
        client = _get_online_client()
    except Exception:
        # 客户端构造失败（今天不可达：取值在导入时已校验）：与下面的未预期异常同一口径——在线只是增益，不能让
        # 识别整体失败。此时还没有档位可看、也没占在线请求计数：记 ERROR 后整份文档走现有本机路径。
        # CancelledError 是 BaseException，不被这里吞掉。
        logger.exception("[online-ocr] online client construction failed unexpectedly; "
                         "the whole document falls back to the local engine")
        return await _ocr_pdf(content, dpi, max_pages, page_range, filename)
    state = client.state
    # ── 进在线前（同步段：到计数 +1 为止不得有 await）──
    # 升档全进程只有这一个调用点，且只在没有任何在线请求进行时尝试（R-14）：账号并发上限 15，
    # 升档瞬间「新请求 12 路 + 旧请求补救 3 路」正好顶到上限，吃到的 429 会被记成一次失败的升档。
    if _online_requests == 0:
        state.try_recover(state.now_ms())  # 状态机的时钟是毫秒——传秒会让冷却差一千倍
    if state.effective_concurrency() <= 0:
        # 档位已是 local：现有本机路径。不等冷却——不为升档让请求挂 5 分钟；也不占在线请求计数。
        return await _ocr_pdf(content, dpi, max_pages, page_range, filename)
    _online_requests += 1
    try:
        return await _recognize_online(client, content, dpi, max_pages, page_range, filename)
    except HTTPException:
        raise  # 页范围非法、PDF 读不了等既有 4xx：原样抛出（回落本机也只会再抛同一个错）
    except Exception:
        # 未预期异常（代码缺陷、加密 PDF 的 ValueError 等；端点失败不抛、都在 failed 里）：在线只是增益，
        # 不能因在线分支的一个缺陷让识别整体失败——记 ERROR 后整份文档走现有本机路径。
        # CancelledError 是 BaseException，不被这里吞掉。
        logger.exception("[online-ocr] online branch failed unexpectedly; "
                         "the whole document falls back to the local engine")
    finally:
        _online_requests -= 1
    return await _ocr_pdf(content, dpi, max_pages, page_range, filename)


async def _recognize_online(client: OnlineOcrClient, content: bytes, dpi: int, max_pages: int,
                            page_range: str, filename: str) -> JSONResponse:
    """在线识别一份 PDF：入口与 _ocr_pdf 一致 → 页级分流 → 在线两轮 → 复读页补救 → 缺页本机补识别 → 拼响应。"""
    started = time.monotonic()
    original_page_count, content = _prepare_pdf(content, max_pages, page_range)
    if content is None:
        reqlog.done_count_only(total=original_page_count)
        return JSONResponse(_count_only_body(original_page_count))

    doc, process_count = _open_pdf(content, max_pages)
    # 补救时间预算从请求开始算（R-30）
    budget = RescueBudget(RESCUE_DEADLINE_S)
    unreadable = 0  # 在线回了空文本的页数
    try:
        layer_pages, pending = _split_pages(doc, process_count)
        # 文档页号 → (最终文本, 产出方, 救回方式, 要不要请人对照原件)；产出方 ∈ online / local / blank（见 _local_outcome）
        final: dict = {}
        remediated: dict = {}  # 走过补救的页的救回方式 → 页数
        if pending:  # 待识别页为空：不联系在线，直接拼响应
            final, remediated, unreadable = await _recognize_pages_online(
                client, doc, content, pending, dpi, filename, process_count, budget)
    finally:
        doc.close()

    # 页按文档页号升序（与 _ocr_pdf 同形）；OCR 页无论在线还是本机产出，source 都是 "ocr"
    pages = sorted(
        layer_pages + [{"page": number, "text": text, "source": "ocr",
                        **_page_provenance(origin, rescued, attention)}
                       for number, (text, origin, rescued, attention) in final.items()],
        key=lambda entry: entry["page"])
    online_count = sum(1 for _t, origin, _r, _a in final.values() if origin == "online")
    local_count = sum(1 for _t, origin, _r, _a in final.values() if origin == "local")
    blank_count = len(final) - online_count - local_count
    attention_count = sum(1 for _t, _o, _r, attention in final.values() if attention)
    # engine 是 API 的缓存路由键（R-24）：API 按它落桶，知识库（强制本机）只读本机桶。至少一页的最终文本来自
    # 在线端点就是 deepseek——在线页与本机页混合的批次也是（含「删废字的半页因本机没认出字而被保留」的页）；
    # 混合批次若标 local，会落进本机桶，被之后的知识库请求当成纯本机产出命中。一页在线产出都没有才是 local
    # （全是文字层页、在线页全部失败后被本机重做、只有空白页）。在线回了空文本的页先交本机复核，本机也认不出
    # 才留空且不计入任何一方（R-27）；本机认出了字的走补救链，救回来的算在线产出（R-28）——所以算在线产出的页
    # 都是非空文本。精确构成由汇总行的 online= / local= / blank= 给出。
    engine = "deepseek" if online_count else "local"
    # 每个走在线的请求结束一行：只有计数与耗时，不记页文本、密钥、请求头。
    # repeat= 走过补救的页数（复读页 + 在线回空文本的页）；empty= 在线回空文本的页数；skipped= 补救预算用完后没发的请求数
    logger.debug(
        "[online-ocr] engine=%s level=%s pages=%d text_layer=%d online=%d local=%d blank=%d repeat=%d empty=%d "
        "remediated=%s attention=%d skipped=%d elapsed=%.1fs",
        engine, client.state.level, process_count, len(layer_pages), online_count, local_count, blank_count,
        sum(remediated.values()), unreadable, _remediated_label(remediated), attention_count, budget.skipped,
        time.monotonic() - started)
    text = "\n\n".join(p["text"] for p in pages)
    reqlog.done_pdf(
        total=original_page_count,
        processed=len(pages),
        chars=len(text),
        online=online_count,
        local=local_count,
        blank=blank_count,
        repeat=sum(remediated.values()),
        attention=attention_count,
        text_layer=len(layer_pages),
    )
    return JSONResponse(
        {
            "text": text,
            "page_count": original_page_count,
            "processed_pages": len(pages),
            "pages": pages,
            "engine": engine,
        }
    )


def _split_pages(doc, process_count: int) -> tuple:
    """页级分流：返回 (文字层页的结果条目, 待识别页的文档页号——1-based、升序)。"""
    layer_pages: list[dict] = []
    pending: list[int] = []
    for index in range(process_count):
        page = doc[index]
        if _use_text_layer(page):
            layer_pages.append(_text_layer_entry(page, index + 1))
        else:
            pending.append(index + 1)
    return layer_pages, pending


async def _recognize_pages_online(client: OnlineOcrClient, doc, content: bytes, pending: list,
                                  dpi: int, filename: str, process_count: int, budget: RescueBudget) -> tuple:
    """在线识别的第 2–5 步。返回 (final, remediated, 在线回空文本的页数)：final = {文档页号: (最终文本, 产出方,
    救回方式, 要不要对照原件)}，产出方 ∈ online / local / blank（见 _local_outcome）。"""
    # 待识别页恰好是全部页时把原字节直接交给客户端，省一次子 PDF 构建。这不外发原文件：客户端分份时每份都会经
    # online_ocr.build_upload_pdf 重建成新的子 PDF，不带原文件的元数据（作者、标题、关键词）与内嵌文件，也不带
    # 页面注释里页面上看不见的信息（链接、便签、页面附件、批注文字与批注人、表单动作等）——test_main 有 wire 级
    # 用例钉着
    first_sub = content if len(pending) == len(doc) else _sub_pdf(doc, pending)
    online = await _upload_rounds(client, doc, pending, first_sub, budget)
    online, halves, remediated, hard = await _remediate_repeat_pages(client, doc, online, budget)
    # 仍未识别的页、在线回了空文本的页（R-27）合并，一并交本机——同一次分块识别，不另起一次。
    # 在线没救回的难页（hard）不在这里：它们另起批次、本机认五遍再合并（_recognize_hard_pages_local）。
    # 已成功的页不重做——不重复计费。
    blank_online = {number for number, entry in online.items() if not entry["text"].strip()}
    local_pages = sorted(((set(pending) - set(online)) - set(hard)) | blank_online)
    local_texts = await _recognize_local_pages(doc, local_pages, dpi, filename, process_count)
    # 在线回空文本、本机却认出了字的页：在线读不了这一页，是难页——补救链救（R-28）；救不回的并入难页交本机多路。
    # 本机也认不出的留空（空白页是中性页），不走补救链
    rescued, still_hard = await _rescue_blank_pages(
        client, doc, [number for number in sorted(blank_online) if local_texts.get(number, "").strip()], budget)
    hard.update(still_hard)
    for number, entry in rescued.items():
        _bump(remediated, entry.get("remediation") or "unknown")
    hard_texts = await _recognize_hard_pages_local(doc, hard, dpi, filename, process_count)
    final = {number: (entry["text"], "online", entry.get("remediation"),
                      entry.get("remediation") in ATTENTION_REMEDIATION)
             for number, entry in rescued.items()}
    final.update({number: (entry["text"], "online", entry.get("remediation"),
                           entry.get("remediation") in ATTENTION_REMEDIATION)
                  for number, entry in online.items() if number not in blank_online})
    for number, text in local_texts.items():
        if number not in rescued:  # 救回来的页用在线的整页，不用本机单路的读数
            final[number] = _local_outcome(text)
    for number, text in hard_texts.items():
        half = halves.get(number, "")
        if text.strip():
            # 本机多路合并后认出了字：用本机的整页。这一页可能不完整——请人对照原件
            final[number] = (text, "local", "local_multipass", True)
            _bump(remediated, "local_multipass")
        elif half.strip():
            # 本机一个字也没认出：保留删废字后的半页（半页胜过空页），这一页仍算在线产出（R-17）
            final[number] = (half, "online", "trim", True)
            _bump(remediated, "trim")
        else:
            # 半页也没有、本机也没认出字：留空，哪一方都不算
            final[number] = ("", "blank", None, False)
            _bump(remediated, "local")
    return final, remediated, len(blank_online)


async def _upload_rounds(client: OnlineOcrClient, doc, pending: list, first_sub: bytes, budget: RescueBudget) -> dict:
    """第一轮 + 至多一轮补发。返回 {文档页号: {"text", "finish_reason"}}——只含拿到了文本的页，其余由调用方落本机。

    失败分级与降档记录都在客户端里做（kind / retry_after / timed_out），这里只消费 failed 补缺页。
    降级证据按请求计（R-46）：一次请求内 unavailable 至多记一次——第一轮已记过，补发一轮不再记。
    """
    state = client.state
    online: dict = {}
    sent = pending  # 有序页表：这一轮发出的子 PDF 里第 i 页（0-based）对应文档第 sent[i] 页
    result = await client.recognize_pdf(first_sub, page_offset=sent[0])
    # 第一轮记过 unavailable，补发一轮就不重复记（第一轮只有 429、补发才 unavailable 的照记——那是本请求的第一次）。
    # 不这样的话，拒连 / 5xx 这类几毫秒就失败的种类会在同一个请求里连记两次：一次网络抖动直接把档位从
    # full 打到 local，之后至少 5 分钟只走本机。「连续两次不可用 → 回落本机」自此指两个请求。
    record_unavailable = result.degrade != "unavailable"
    _take_online_pages(online, result, sent)
    failed_pages, timed_out, rate_limited = _failed_doc_pages(result, sent)
    if not failed_pages or state.effective_concurrency() <= 0:
        return online  # 没有缺页，或档位已到 local：不再向端点发任何请求
    # 超时的区间不补发（R-16）：单份已等了 240 秒，再等一轮只会让调用方更晚拿到结果
    resend = [page for page in sorted(failed_pages) if page not in timed_out]
    if not resend:
        return online
    if budget.exhausted():
        budget.skip(sent[0], "resend")  # 补救预算已用完（R-30）：缺页直接交本机
        return online
    if rate_limited:
        # 429 出现时同批其它份还在飞，份内立刻重试大概率再吃 429；第一轮打完、档位已降到 8 之后再补发
        await _pause(_retry_pause(result.failed))
        if budget.exhausted():
            budget.skip(sent[0], "resend")  # 等退避期间预算用完（R-30）：不再补发
            return online
    sent = resend
    result = await client.recognize_pdf(_sub_pdf(doc, resend), page_offset=sent[0],
                                        record_unavailable=record_unavailable)
    _take_online_pages(online, result, sent)  # 这一轮仍失败的区间全部算「仍未识别」
    return online


async def _remediate_repeat_pages(client: OnlineOcrClient, doc, online: dict, budget: RescueBudget) -> tuple:
    """复读页（finish_reason=length）补救。复读的原样文本不得进下游：不成即从 online 摘掉、落本机。

    返回 (online, halves, remediated, hard)：
    - online 里剩下的都是可用的在线整页（含补救救回的），带 remediation（最后起作用的那一步）；
    - halves = {文档页号: 删废字后的半页}——算不算数由本机多路识别决定（R-17），调用方不把这一页交普通补识别；
    - hard = {文档页号: 这一页留给本机多路的东西}——在线没救回的难页（补救全败的、只剩半页的、补救抛了未预期
      异常的、档位已到 local 没补救的、补救预算用完没发的）：rotation = 这一页顺时针转了多少度就正（没判过时没有这一项，
      本机多路自己判，R-33），partial = 在线正常结束、但另一条没认出来的那几条的可见文字。这些页的归属
      （local_multipass / trim / local）在本机识别之后结算；
    - remediated = {救回方式: 页数}。
    仅当档位仍可用才向端点发：档位已到 local 就不再发任何请求，复读页直接交本机多路（它们是复读过的，仍是难页）。
    """
    repeat_items = []
    for number in sorted(online):
        if online[number].get("finish_reason") == "length":
            repeat_items.append((number, online.pop(number)))
    halves: dict = {}
    remediated: dict = {}
    hard: dict = {}
    if not repeat_items:
        return online, halves, remediated, hard
    numbers = [number for number, _entry in repeat_items]
    if client.state.effective_concurrency() <= 0:
        hard.update({number: {} for number in numbers})
        return online, halves, remediated, hard
    notes = {number: {} for number in numbers}
    # 各抽单页 PDF 并发补救（函数内自带 3 路限流；端点失败只算本步不成，不抛、不记降级）。
    # return_exceptions：某一页的补救抛了未预期异常时，其余页的补救不得脱队继续跑——等全部结束再逐页结算
    results = await asyncio.gather(*(
        remediate_length_page(client, _sub_pdf(doc, [number]), number, text=entry["text"],
                              orient=_orient_page(doc, number), notes=notes[number], budget=budget)
        for number, entry in repeat_items), return_exceptions=True)
    rescued, failed = _settle_remediations(numbers, results, notes)
    for number, fixed in rescued.items():
        if fixed.get("incomplete"):
            halves[number] = fixed["text"]
            hard[number] = notes[number]
        else:
            online[number] = {"text": fixed["text"], "finish_reason": "stop",
                              "remediation": fixed.get("remediation")}
            _bump(remediated, fixed.get("remediation") or "unknown")
    hard.update(failed)
    return online, halves, remediated, hard


def _settle_remediations(numbers: list, results, notes: dict) -> tuple:
    """逐页结算补救结果（_remediate_repeat_pages 与 _rescue_blank_pages 共用）。返回 (救回的页 {页号: 条目},
    没救回的页 {页号: notes}——notes 里可能有 rotation / partial，留给本机多路）。

    某一页的补救抛了未预期异常（代码缺陷）：只算这一页补救不成——落本机多路，不影响其余页；不记降级。
    异常消息里可能带页文本，只记异常类名。取消等 BaseException 照常上抛，不吞。
    """
    rescued: dict = {}
    failed: dict = {}
    for number, fixed in zip(numbers, results):
        if isinstance(fixed, BaseException):
            if not isinstance(fixed, Exception):
                raise fixed  # 取消等 BaseException：照常上抛，不吞
            logger.warning("remediate page=%s raised %s; this page falls back to the local engine",
                           number, type(fixed).__name__)
            fixed = None
        if fixed is None:
            failed[number] = notes[number]
        else:
            rescued[number] = fixed
    return rescued, failed


async def _rescue_blank_pages(client: OnlineOcrClient, doc, numbers: list, budget: RescueBudget) -> tuple:
    """在线回空文本、本机单路却认出了字的页：走补救链（R-28）——版面重发、图片重发、转正整页 / 上下两条 / 红通道；
    不带原文本，所以没有「删废字」那一步。在线读不了这一页，本机单路的读数多半也不全，不能就这么当本机产出交出去。

    档位已到 local：不发请求，全部直接交本机多路。返回 (救回的页 {页号: 条目}, 没救回的页 {页号: notes})。
    """
    if not numbers:
        return {}, {}
    notes = {number: {} for number in numbers}
    if client.state.effective_concurrency() <= 0:
        return {}, notes
    results = await asyncio.gather(*(
        remediate_length_page(client, _sub_pdf(doc, [number]), number,
                              orient=_orient_page(doc, number), notes=notes[number], budget=budget)
        for number in numbers), return_exceptions=True)
    return _settle_remediations(numbers, results, notes)


# ── 难页：判朝向、本机多路 ────────────────────────────────────────────────────────


def _probe_image(page) -> Image.Image:
    """判朝向用的小图（在事件循环线程上渲染：PyMuPDF 不跨线程）。"""
    image = _render_page(page, ORIENTATION_PROBE_DPI)
    longest = max(image.size)
    if longest > ORIENTATION_PROBE_MAX_SIDE:
        ratio = ORIENTATION_PROBE_MAX_SIDE / longest
        image = image.resize((max(1, round(image.size[0] * ratio)), max(1, round(image.size[1] * ratio))), Image.LANCZOS)
    return image


async def _detect_rotation(image) -> int:
    """页面顺时针转多少度就正（0/90/180/270）。引擎放 executor；出错按 0 并告警——判朝向只是锦上添花，不拦补救。

    不占 _ocr_lock：一次不到半秒的探测，不该让别的请求的本机批次排队，也不该让 /health 显示成在识别。
    """
    loop = asyncio.get_running_loop()
    try:
        return await loop.run_in_executor(None, detect_page_rotation, image)
    except Exception as exc:  # CancelledError 不是 Exception
        logger.warning("page orientation: detector raised %s; the page is treated as upright", type(exc).__name__)
        return 0


def _orient_page(doc, number: int):
    """给补救链的判朝向函数：不看补救链手里那张 200 DPI 的图，自己从文档渲染一张小图来判。"""
    async def orient(_rescue_image):
        return await _detect_rotation(_probe_image(doc[number - 1]))
    return orient


def _hard_pass_dpi(page, dpi: int) -> int:
    """难页本机多路里三张高分辨率图的分辨率：不低于 HARD_PASS_DPI，但整页像素数不超过 HARD_PASS_MAX_PIXELS
    （大图纸按比例降）。A4 正好是 300 DPI。"""
    width, height = page.rect.width, page.rect.height
    if width <= 0 or height <= 0:
        return max(dpi, HARD_PASS_DPI)
    affordable = 72 * math.sqrt(HARD_PASS_MAX_PIXELS / (width * height))
    return max(1, min(max(dpi, HARD_PASS_DPI), math.floor(affordable + 1e-9)))


def _hard_page_renders(page, rotation: int, dpi: int) -> tuple:
    """难页本机多路的两张原图（都转正了）：(原样, 高分辨率)。在事件循环线程上调用——PyMuPDF 不跨线程。"""
    fine_dpi = _hard_pass_dpi(page, dpi)
    return (rotate_cw(_render_page(page, dpi), rotation),
            rotate_cw(_render_page(page, fine_dpi), rotation))


def _hard_page_variants(base: Image.Image, fine: Image.Image) -> list:
    """难页本机多路的五张图（都转正了）：原样与去红章各一张（请求的 dpi），红通道、去红章、去红章二值化各一张（高分辨率）。

    第一张就是现状那一遍（原样、同样的 dpi）：它当底稿，别的路只往里添有旁证的行——现状认出的内容不会丢。
    纯图像处理、不碰 PyMuPDF：调用方把它放 executor 里跑，不占事件循环线程。
    """
    dered = remove_red(fine)
    return [base, remove_red(base), red_channel(fine), dered, binarize(dered)]


async def _recognize_hard_pages_local(doc, hard: dict, dpi: int, filename: str, process_count: int) -> dict:
    """在线没救回的难页：本机认五遍（_hard_page_variants），按 text_fusion.fuse_lines 合并。返回 {文档页号: 合并后的文本}。

    一页一批五张图，经 _run_ocr_batch（持 _ocr_lock、executor 里跑、线程池里并发）。在线已经正常结束、但另一条
    没认出来的那一条也当一路读数：它和任何一路本机读数一致才算旁证——只有在线读到的行添不进来（在线会猜）。

    进多路之前页面要是正的：补救链判过朝向就用它的（notes 里的 rotation）；没判过（档位已到 local 没补救、补救在判之前
    就抛了、预算用完没发）在这里判一次（R-33）——横着扫的证照不转正，五路都认不出。

    事件循环线程上只留页面渲染（PyMuPDF 不跨线程）：图像后处理与几路合并是纯计算，放 executor 里。
    """
    texts: dict = {}
    loop = asyncio.get_running_loop()
    for number in sorted(hard):
        page = doc[number - 1]
        rotation = hard[number].get("rotation")
        if rotation is None:
            rotation = await _detect_rotation(_probe_image(page))
        base, fine = _hard_page_renders(page, rotation, dpi)
        images = await loop.run_in_executor(None, _hard_page_variants, base, fine)
        detail = f"{filename} p{number}-{number}(1页难页多路识别)/{process_count}"
        primary, *alternates = await _run_ocr_batch(images, detail)
        texts[number] = (await loop.run_in_executor(
            None, fuse_lines, primary, alternates + list(hard[number].get("partial") or [])))[0]
    return texts


def _page_provenance(origin: str, remediation, attention: bool) -> dict:
    """页上的来源标记：engine（这一页最终是谁认的）、remediation（最后起作用的补救方式）、attention（要请人对照原件）。

    空白页什么都不带（哪一方都没认出字，说明不了来源）。
    """
    if origin == "blank":
        return {}
    marks = {"engine": "deepseek" if origin == "online" else "local"}
    if remediation:
        marks["remediation"] = remediation
    if attention:
        marks["attention"] = True
    return marks


async def _recognize_local_pages(doc, page_numbers: list, dpi: int, filename: str, process_count: int) -> dict:
    """缺页本机补识别：返回 {文档页号: 本机文本}。

    与 _ocr_pdf 同一分块口径（OCR_CHUNK_PAGES 页渲染→识别→释放像素，避免整本 PDF 的像素图常驻内存——
    端点整体不可用时这里可能是整份文档）；每块经 _run_ocr_batch（持 _ocr_lock、executor 里跑、设置 _busy）。
    """
    texts: dict = {}
    for start in range(0, len(page_numbers), OCR_CHUNK_PAGES):
        batch = page_numbers[start:start + OCR_CHUNK_PAGES]
        images = [_render_page(doc[number - 1], dpi) for number in batch]
        detail = f"{filename} p{batch[0]}-{batch[-1]}({len(batch)}页本机补识别)/{process_count}"
        texts.update(zip(batch, await _run_ocr_batch(images, detail)))
    return texts


def _local_outcome(text: str) -> tuple:
    """本机补识别的一页：认出了字算本机产出；一个字也没认出留空串，哪一方都不算（空白页是中性页，R-27）。

    用在在线没拿到的缺页，以及在线回空文本、本机也认不出的页（这两样说明不了是哪一方认出来的，都不用请人对照原件：
    后两项是 None / False）。在线回空文本而本机认出了字的页不归这里——它们去走补救链（_rescue_blank_pages，R-28）。
    """
    return (text, "local", None, False) if text.strip() else ("", "blank", None, False)


def _doc_page(sent: list, page: int) -> Optional[int]:
    """端点回的页号 → 文档页号（经有序页表）。越界的页号不对应文档任何一页，丢弃。"""
    index = page - sent[0]
    return sent[index] if 0 <= index < len(sent) else None


def _take_online_pages(online: dict, result, sent: list) -> None:
    """把一轮结果里的成功页并入 online：端点偶尔回重复页号，后到的覆盖先到的。"""
    for entry in result.pages:
        number = _doc_page(sent, entry["page"])
        if number is not None:
            online[number] = {"text": entry["text"], "finish_reason": entry.get("finish_reason")}


def _failed_doc_pages(result, sent: list) -> tuple:
    """一轮的 failed → (覆盖的文档页号集合, 其中超时的页号集合, 是否有 429)。

    failed 的区间可能是子份区间（2xx 却少页时按连续段合并）：按 first..last 逐页展开，不假设一条 = 一整份。
    """
    pages, timed_out, rate_limited = set(), set(), False
    for entry in result.failed:
        rate_limited = rate_limited or entry.get("kind") == "rate_limit"
        for page in range(entry["first"], entry["last"] + 1):
            number = _doc_page(sent, page)
            if number is None:
                continue
            pages.add(number)
            if entry.get("timed_out"):
                timed_out.add(number)
    return pages, timed_out, rate_limited


def _retry_pause(failed: list) -> float:
    """补发前的等待秒数（R-16）：429 条目 Retry-After 的最大值，缺失则 1 秒，封顶 5 秒。"""
    waits = [entry["retry_after"] for entry in failed if entry.get("retry_after")]
    return min(max(waits) if waits else 1.0, 5.0)


async def _pause(seconds: float) -> None:
    """补发前按 Retry-After 等待。单独成函数便于测试替换（不真等）；等待期间不持 _ocr_lock。"""
    await asyncio.sleep(seconds)


def _bump(counts: dict, key: str) -> None:
    counts[key] = counts.get(key, 0) + 1


def _remediated_label(counts: dict) -> str:
    """汇总行里的 remediated=…：按补救链顺序列出有数的方式，没有则记 -。"""
    known = ("rich_layout", "png", "upright", "strips", "strips_red", "local_multipass", "trim", "local")
    order = [key for key in known if counts.get(key)]
    order += [key for key in counts if counts.get(key) and key not in known]
    return ",".join(f"{key}:{counts[key]}" for key in order) or "-"


async def _ocr_image(content: bytes) -> JSONResponse:
    try:
        img = Image.open(io.BytesIO(content))
    except Exception as e:
        raise HTTPException(status_code=422, detail=f"Image open failed: {e}")

    text = await _run_ocr_single(img)
    reqlog.done_image(chars=len(text))
    return JSONResponse(
        {
            "text": text,
            "page_count": 1,
            "processed_pages": 1,
            "pages": [{"page": 1, "text": text, "source": "ocr", "engine": "local"}],
        }
    )
