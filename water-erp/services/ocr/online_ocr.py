"""DeepSeek 专用 OCR 端点在线客户端（`/v1/tools/ocr`）与降级状态。

本模块只负责两件事：与在线端点通信、记录端点健康。`/ocr` 在线分支、回落本机与
复读页补救由 main.py 编排。

- 分片：每份 ≤ shard_max_mb MiB 且 ≤ shard_max_pages 页（split_shards 纯函数）。
- 并发：按 DegradeState 当前档位放行——full→full_concurrency、degraded→degraded_concurrency、
  local→0（一份都不发）。每次取额度重读档位：降档后排队的份按新档位走，已在飞的不打断。
- 单份总超时 240s（服务端上限 180s；客户端多等一会拿到确定结果）。
- 失败分级：HTTP 429 → rate_limit（只降一档到 degraded）；传输错/超时/5xx/401/403 →
  unavailable（降档）；其它 4xx（400 多余字段、413 超体积）与畸形 2xx → unavailable 但不计入降级。
- 所有请求走 httpx.AsyncClient(trust_env=False) 直连：dev 进程继承 shell 代理变量，不得走代理。
"""

import asyncio
import time
from dataclasses import dataclass
from typing import Literal, Optional

import httpx
import pymupdf

DEFAULT_FULL_CONCURRENCY = 12
DEFAULT_DEGRADED_CONCURRENCY = 8
DEFAULT_RECOVER_MS = 300_000
DEFAULT_SHARD_MAX_MB = 40
DEFAULT_SHARD_MAX_PAGES = 200
# 单份总超时：服务端单请求上限 180s，客户端多等一截拿到确定结果（成功/失败），而不是悬挂
SHARD_TIMEOUT_S = 240.0
# 端点只收两个字段：purpose 与 file，多一个字段即 400
OCR_PURPOSE = "text_recognition"

Level = Literal["full", "degraded", "local"]
FailureKind = Literal["rate_limit", "unavailable"]


# ── 降级状态 ────────────────────────────────────────────────────────────────────

class DegradeState:
    """在线端点健康档位（进程级共用：所有 /ocr 请求同一份——各持一份会出现 A 降了档 B 仍按 12 发）。

    只降一档、同档幂等：
    - rate_limit（HTTP 429）：full → degraded；degraded 不再降（服务是好的、只是忙）。
    - unavailable（传输错/超时/5xx/鉴权失败）：full → degraded → local；两次才回落本机（一次抖动不至于）。
    effective_concurrency：full→full_concurrency、degraded→degraded_concurrency、local→0（一份都不发）。
    """

    def __init__(
        self,
        full_concurrency: int = DEFAULT_FULL_CONCURRENCY,
        degraded_concurrency: int = DEFAULT_DEGRADED_CONCURRENCY,
        recover_ms: int = DEFAULT_RECOVER_MS,
    ) -> None:
        self.level: Level = "full"
        self.inflight = 0
        self.last_failure_at: Optional[float] = None
        self.last_recover_at: Optional[float] = None
        self.recover_ms = recover_ms
        self.full_concurrency = max(1, int(full_concurrency))
        self.degraded_concurrency = max(1, int(degraded_concurrency))

    def effective_concurrency(self) -> int:
        if self.level == "full":
            return self.full_concurrency
        if self.level == "degraded":
            return self.degraded_concurrency
        return 0

    def record_failure(self, kind: FailureKind, now: Optional[float] = None) -> None:
        """记一次失败：刷新 last_failure_at（不降档时也刷新——冷却从最近一次失败起算），再降一档。"""
        self.last_failure_at = time.monotonic() if now is None else now
        if self.level == "local":
            return
        if self.level == "degraded":
            if kind == "unavailable":
                self.level = "local"
            return
        self.level = "degraded"

    def begin_upload(self) -> None:
        self.inflight += 1

    def end_upload(self) -> None:
        # 在 finally 里调用：异常路径、重复调用都不得减成负数
        self.inflight = max(0, self.inflight - 1)

    def try_recover(self, now: float) -> bool:
        """升档钩子——本任务恒返回 False、不改状态。

        冷却期满 + 在飞清零的升档判定（含升档后窗口内再失败退回重计时、连续失败冷却翻倍）
        由 Task 2 实现；Task 3 在每次取并发额度前调用。
        """
        return False


# ── 结果对象 ────────────────────────────────────────────────────────────────────

@dataclass
class RecognizeResult:
    """一次 recognize_pdf 的结果。

    pages：成功页 [{page, text, finish_reason}]，按页号升序；page 是文档页号 = page_offset + 份内 index。
    failed：失败份 [{first, last, kind, detail}]，first/last 是该份覆盖的文档页号（闭区间）。
    单份失败不丢弃其它份的结果。
    """

    pages: list[dict]
    failed: list[dict]


def _failure(first: int, last: int, kind: str, detail: str) -> dict:
    return {"first": first, "last": last, "kind": kind, "detail": detail}


# ── 分片 ────────────────────────────────────────────────────────────────────────

def split_shards(doc_bytes: bytes, max_mb: int, max_pages: int) -> list[bytes]:
    """把 PDF 切成子 PDF：每份 ≤ max_mb MiB 且 ≤ max_pages 页；按页序连续、无重无漏。纯函数。

    单页本身超过字节上限的仍单独成份（无法再切）——由端点按 413 拒绝、调用方回落本机。
    非法/加密 PDF 抛 ValueError。
    """
    doc = _open_pdf(doc_bytes)
    try:
        return [data for _, _, data in _split_doc(doc, max_mb, max_pages)]
    finally:
        doc.close()


def _split_doc(doc, max_mb: int, max_pages: int) -> list[tuple]:
    """在已打开的 doc 上切分，返回 [(首页下标, 末页下标, 子 PDF 字节)]，下标 0-based 闭区间。"""
    max_bytes = max(1, int(max_mb)) * 1024 * 1024
    max_pages = max(1, int(max_pages))
    total = len(doc)
    shards = []
    start = 0
    while start < total:
        take = min(max_pages, total - start)
        # 先按页数上限整份构建；超字节上限再按体积比例缩页数（留 5% 余量、至少减 1 页）直到装得下，
        # 只剩一页仍超限则照单发出（见 split_shards 说明）。子 PDF 体积只有构建后才知道。
        while True:
            data = _build_sub_pdf(doc, start, start + take - 1)
            if len(data) <= max_bytes or take == 1:
                break
            take = max(1, min(take - 1, int(take * max_bytes / len(data) * 0.95)))
        shards.append((start, start + take - 1, data))
        start += take
    return shards


def _build_sub_pdf(doc, first: int, last: int) -> bytes:
    sub = pymupdf.open()
    try:
        sub.insert_pdf(doc, from_page=first, to_page=last)
        return sub.tobytes()
    finally:
        sub.close()


def _open_pdf(doc_bytes: bytes):
    try:
        doc = pymupdf.open(stream=doc_bytes, filetype="pdf")
    except Exception as exc:
        raise ValueError(f"无法打开 PDF: {exc}") from exc
    if doc.needs_pass:
        doc.close()
        raise ValueError("PDF 已加密，无法分片")
    return doc


# ── 并发闸 ──────────────────────────────────────────────────────────────────────

class _TierGate:
    """按 DegradeState 当前档位放行的并发闸（替代定长 asyncio.Semaphore）。

    每次取额度都重读 effective_concurrency()：降档后排队的份按新档位放行，已在飞的不打断；
    额度为 0（local）直接拒绝——调用方不发请求。在飞计数直接用 DegradeState.inflight：
    取到额度即 begin_upload，release 即 end_upload（调用方在 finally 里 release）。
    等待者每次等待新建 Future，而非 asyncio.Condition/Semaphore：后两者首次使用即绑定事件循环，
    长生命周期客户端跨多个事件循环（单测多次 asyncio.run）会报绑错循环。
    """

    def __init__(self, state: DegradeState) -> None:
        self._state = state
        self._waiters: list[asyncio.Future] = []

    async def acquire(self) -> bool:
        while True:
            limit = self._state.effective_concurrency()
            if limit <= 0:
                self._wake_all()  # 额度归零：其余等待者也不必再等 release，各自退出
                return False
            if self._state.inflight < limit:
                self._state.begin_upload()
                return True
            waiter = asyncio.get_running_loop().create_future()
            self._waiters.append(waiter)
            try:
                await waiter
            except asyncio.CancelledError:
                if waiter in self._waiters:
                    self._waiters.remove(waiter)
                raise

    def release(self) -> None:
        self._state.end_upload()
        self._wake_all()  # 唤醒全部：各自重读档位与在飞数，额度不够的再睡（wake-one 遇降档会漏醒）

    def _wake_all(self) -> None:
        waiters, self._waiters = self._waiters, []
        for waiter in waiters:
            if not waiter.done():
                waiter.set_result(None)


# ── 客户端 ──────────────────────────────────────────────────────────────────────

class OnlineOcrClient:
    """DeepSeek 专用 OCR 端点客户端：分片 → 按档位并发上传 → 解析单份响应。

    base_url 是完整端点 URL（如 https://api.deepseek.com/v1/tools/ocr），原样 POST。
    transport 供测试注入 httpx.MockTransport；缺省直连传输层。
    """

    def __init__(
        self,
        api_key: str,
        base_url: str,
        concurrency: int = DEFAULT_FULL_CONCURRENCY,
        shard_max_mb: int = DEFAULT_SHARD_MAX_MB,
        shard_max_pages: int = DEFAULT_SHARD_MAX_PAGES,
        *,
        degraded_concurrency: int = DEFAULT_DEGRADED_CONCURRENCY,
        recover_ms: int = DEFAULT_RECOVER_MS,
        timeout_s: float = SHARD_TIMEOUT_S,
        transport: Optional[httpx.AsyncBaseTransport] = None,
    ) -> None:
        self._api_key = api_key
        self._base_url = base_url
        self.shard_max_mb = max(1, int(shard_max_mb))
        self.shard_max_pages = max(1, int(shard_max_pages))
        self._timeout_s = float(timeout_s)
        self.state = DegradeState(
            full_concurrency=concurrency,
            degraded_concurrency=degraded_concurrency,
            recover_ms=recover_ms,
        )
        self._gate = _TierGate(self.state)
        # 显式建传输层再注入：缺省 AsyncHTTPTransport(trust_env=False)；测试注入 MockTransport。
        # 两层都 trust_env=False：客户端层不读环境代理变量，传输层不读环境 CA 包——dev 进程继承 shell 代理，必须直连。
        self._transport = (
            transport if transport is not None else httpx.AsyncHTTPTransport(trust_env=False)
        )
        self._http = httpx.AsyncClient(
            transport=self._transport, trust_env=False, timeout=httpx.Timeout(self._timeout_s)
        )

    async def aclose(self) -> None:
        """关闭底层连接池（进程 shutdown 时调用）。"""
        await self._http.aclose()

    async def recognize_pdf(self, content: bytes, page_offset: int = 0) -> RecognizeResult:
        """识别一段 PDF：内部分片、并发上传、汇总为 RecognizeResult。

        单份失败只记入 failed，不影响其它份；只有整段无法进行（非法/加密 PDF）才抛 ValueError。
        档位已是 local 时一份都不发，整段记一条 failed 交调用方走本机。
        """
        doc = _open_pdf(content)
        try:
            total = len(doc)
            if total == 0:
                return RecognizeResult([], [])
            if self.state.effective_concurrency() <= 0:
                return RecognizeResult([], [
                    _failure(page_offset, page_offset + total - 1, "unavailable",
                             "在线档位为 local（已回落本机），整段未向在线端点发送"),
                ])
            # 切分是同步 CPU 操作（insert_pdf + tobytes）。PyMuPDF 非线程安全，本服务全部 PyMuPDF
            # 调用都在事件循环线程上（main.py 亦然），故不下放 executor。
            shards = _split_doc(doc, self.shard_max_mb, self.shard_max_pages)
        finally:
            doc.close()

        results = await asyncio.gather(
            *(self._upload_shard(data, page_offset + first, page_offset + last)
              for first, last, data in shards),
            return_exceptions=True,
        )
        pages: list[dict] = []
        failed: list[dict] = []
        for item in results:
            if isinstance(item, BaseException):
                # 非预期异常（代码 bug）：不冒充「端点不可用」，原样上抛
                raise item
            shard_pages, shard_failed = item
            pages.extend(shard_pages)
            failed.extend(shard_failed)
        pages.sort(key=lambda page: page["page"])  # 各份乱序返回，按文档页号归位
        return RecognizeResult(pages, failed)

    async def _upload_shard(self, data: bytes, first: int, last: int) -> tuple[list[dict], list[dict]]:
        # 取额度即计在飞（begin_upload）；额度为 0（local）时不发请求
        if not await self._gate.acquire():
            return [], [_failure(first, last, "unavailable", "在线档位降为 local（回落本机），本份未发送")]
        try:
            return await self._send_shard(data, first, last)
        finally:
            self._gate.release()  # end_upload，并唤醒排队的份重读档位

    async def _send_shard(self, data: bytes, first: int, last: int) -> tuple[list[dict], list[dict]]:
        filename = f"shard-{first:04d}-{last:04d}.pdf"
        try:
            response = await asyncio.wait_for(
                self._http.post(
                    self._base_url,
                    data={"purpose": OCR_PURPOSE},
                    files={"file": (filename, data, "application/pdf")},
                    headers={"Authorization": f"Bearer {self._api_key}"},
                ),
                self._timeout_s,
            )
        except asyncio.TimeoutError:
            return [], self._degrade(first, last, "unavailable", f"单份上传超时（>{self._timeout_s:g}s）")
        except httpx.HTTPError as exc:
            return [], self._degrade(first, last, "unavailable",
                                     f"传输错误 {type(exc).__name__}: {exc}".rstrip())

        status = response.status_code
        if status == 429:
            retry_after = response.headers.get("Retry-After")
            detail = _describe(response) + (f"（Retry-After={retry_after}）" if retry_after else "")
            return [], self._degrade(first, last, "rate_limit", detail)
        if status in (401, 403) or status >= 500:
            return [], self._degrade(first, last, "unavailable", _describe(response))
        if not 200 <= status < 300:
            # 其它 4xx（400 多了字段 / 413 份超体积 等）：请求本身有误，是调用方的 bug，
            # 不是「端点不可用」的证据——记失败但不计入降级。鉴权失败/5xx/传输错才计入。
            return [], [_failure(first, last, "unavailable", _describe(response))]
        return self._parse_response(response, first, last)

    def _parse_response(self, response: httpx.Response, first: int, last: int) -> tuple[list[dict], list[dict]]:
        try:
            payload = response.json()
        except ValueError:
            return [], [_failure(first, last, "unavailable", "响应不是合法 JSON")]
        entries = payload.get("pages") if isinstance(payload, dict) else None
        if not isinstance(entries, list) or not all(isinstance(entry, dict) for entry in entries):
            return [], [_failure(first, last, "unavailable", "响应缺少 pages 列表")]

        count = last - first + 1
        pages: list[dict] = []
        returned = set()
        for position, entry in enumerate(entries):
            index = entry.get("index")
            if not isinstance(index, int) or index < 0:
                index = position  # 响应缺 index：按位置回位
            if index >= count:
                continue  # 超出本份页数的条目不对应文档任何一页，丢弃
            returned.add(index)
            text = entry.get("text")
            pages.append({
                "page": first + index,
                "text": "" if text is None else text,
                "finish_reason": entry.get("finish_reason"),
            })
        # 2xx 却少页：端点有响应、不算不可用（不计入降级），但缺的页必须报出来交调用方补，不得静默丢
        missing = [i for i in range(count) if i not in returned]
        failed = [
            _failure(first + run_first, first + run_last, "unavailable",
                     f"响应缺页（本份 {count} 页仅回 {len(returned)} 页）")
            for run_first, run_last in _runs(missing)
        ]
        return pages, failed

    def _degrade(self, first: int, last: int, kind: str, detail: str) -> list[dict]:
        self.state.record_failure(kind)
        return [_failure(first, last, kind, detail)]


def _runs(indices: list[int]) -> list[tuple]:
    """把升序下标列表合并成连续区间 [(首, 末)]，闭区间。"""
    runs: list = []
    for index in indices:
        if runs and runs[-1][1] == index - 1:
            runs[-1][1] = index
        else:
            runs.append([index, index])
    return [(first, last) for first, last in runs]


def _describe(response: httpx.Response, limit: int = 200) -> str:
    """失败详情：状态码 + 响应体摘录（nginx/WAF 错误页、端点 JSON 错误均可见）。"""
    excerpt = " ".join(response.text.split())[:limit]
    return f"HTTP {response.status_code} {excerpt}".rstrip()
