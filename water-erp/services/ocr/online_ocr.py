"""DeepSeek 专用 OCR 端点在线客户端（`/v1/tools/ocr`）与降级状态。

本模块负责三件事：与在线端点通信、记录端点健康、构建发往端点的上传子 PDF（把源文档里
页面上看不见的信息剥掉，见下面「分片」）。`/ocr` 在线分支、回落本机与复读页补救的调用由 main.py 编排。

- 分片：每份 ≤ shard_max_mb MiB 且 ≤ shard_max_pages 页（split_shards 纯函数）。每份都由 build_upload_pdf 重建成
  新的 PDF——main.py 因此可以把原字节直接交给 recognize_pdf（test_main 有 wire 级用例钉着）。重建不改调用方给的
  源文档（PyMuPDF 的 insert_pdf 会顺手改它，这里原样写回），同一份源文档可以连续重建任意多次。重建后的子 PDF 不带：
  · 文档元数据（作者、标题、关键词）与文档级内嵌文件；
  · 页面注释里页面上看不见的信息——链接、便签、Popup、页面文件附件、多媒体类注释整条不带；留下来的批注去掉动作与
    脚本、悬浮说明、时间戳、关联文件、注释名 /NM 与外部数据字典 /ExData，非表单的批注另去掉批注文字、批注人与
    回复关系；没被追加的页上的表单字段（上级字段带过来的兄弟字段）不带；
  · 不显示的注释——注释标志（/F）带 Invisible、Hidden、NoView 任一位的整条不带，表单字段一样（隐藏的自由文本
    文字画在外观流里，隐藏的字段填写值与外观流都在）。字段标志 /Ff 里没有隐藏位，带值 2（Required，必填）的
    字段照常显示、照常带。属于图层的同样整条不带：注释对象带 /OC（可选内容——所属图层或图层成员字典）的，
    不论图层开没开——上传件不带 OCProperties，没有判断开没开的依据，带上就会在识别端被当成显示中的画出来；
  · 字段类型读不出来就抛错，不当作「不是签名域」：/FT 所指的对象打不开；或没有 /FT、所指不是名字，而它的
    /V 是签名字典或签名流（签名值可以沿 /Parent 继承）——都上抛，整份文档落本机引擎、一个请求都不发；
  · 表单上看不见的：签名域（/FT 为 /Sig，自己带的或沿 /Parent 继承的）的签名值 /V——签署人、时间、原因、地点、
    联系方式、证书与厂商扩展，换成一个空的签名字典（不置 null：MuPDF 见签名域没有签名值，会丢开它自己的外观流、
    另画一个只写着 SIGN 的，签章图样就没了）；没有签名值的签名域（未签名）不动，/V 畸形地写成字典、流以外的置
    null；留下的字段与它们的上级字段上的种子值 /SV、缺省值 /DV、富文本值 /RV；表单字典上除显示所需的六个键
    （Fields、DR、DA、NeedAppearances、Q、SigFlags）以外的键——XFA（整份表单的 XML 定义）、关联文件 /AF、
    计算顺序 /CO 等。
  · 图片流内部的附属信息（JPEG 的 EXIF、XMP、Photoshop 段与注释段、编码结束标记之后的字节；JPEG 2000 容器里四个必需
    盒子以外的盒子，含图片头里的子盒子）——只留解码显色要用的段，按字节删、不重新编码；少见结构改写后逐张解码核对
    像素，读不出、解不开、对不上同样上抛（见 _strip_image_stream_metadata）。
  正文与图片、文字层、显示中的表单字段的字段名与填写值、批注与签章的外观流照旧都在。
  两处是 PyMuPDF 的既有行为，不是这里加的：带回复关系（/IRT）的批注 insert_pdf 本来就不带；一次构建里有多段时，
  后几段里与前面重名的上级字段会被改名（group → "group [79]"），字段名跟着变，显示不受影响。
  细节见 build_upload_pdf。三个上传点（分份、main.py 第一轮的子 PDF、复读页补救的单页子 PDF）都只经它重建。
- 并发：按 DegradeState 当前档位放行——full→full_concurrency、degraded→degraded_concurrency、
  local→0（一份都不发）。每次取额度重读档位：降档后排队的份按新档位走，已在飞的不打断。
- 单份总超时 240s（服务端上限 180s；客户端多等一会拿到确定结果）；连接建立阶段单独 15s
  （`CONNECT_TIMEOUT_S`）——生产网络对 DeepSeek 节点有过间歇拒连/超时，连接卡住时 15 秒内失败，
  不等操作系统一两百秒后才报错（`httpx.ConnectTimeout` 属传输错误 → unavailable，不记 timed_out）。
- 失败分级：HTTP 429 → rate_limit（只降一档到 degraded）；传输错/超时/5xx/401/403 →
  unavailable（降档）；其它 4xx（400 多余字段、413 超体积）与畸形 2xx/缺页 2xx → unavailable 但不计入降级。
- 降级按批记（R-9）：份内失败不记降级，recognize_pdf 在**批结束**时至多记一次——同批有多份
  unavailable 记 unavailable，否则有 rate_limit 记 rate_limit。一次网络抖动让同批几份同时失败只是
  「一批失败」；按份记会让一批之内连降两档直落 local。落到 local 的是「连续两次按批记的 unavailable」。
- 一次请求至多记一次 unavailable（R-46）：main.py 给同一请求的补发一轮传 record_unavailable=False——
  第一轮已记过就不再记（rate_limit 重复记无害，照记）。于是「连续两次」= 连续两个请求；不这样的话，
  拒连、5xx 这类快速失败会在一秒内连记两次，一次抖动就把档位打到 local。
- 失败原因可见：每个失败条目带机器可读的 reason（FailureReason 封闭集合；HTTP 失败另带 status、传输错另带
  error=异常类名），detail 只写状态码/种类。有失败的一批在每批 INFO 行之后补一行 WARNING，按 reason 计数
  （`[online-ocr] batch failures …`）。日志与条目都不带响应体——鉴权失败时服务商的错误体会回显密钥片段，
  畸形 2xx 的响应体可能就是页文本。
- 升档：DegradeState.try_recover——冷却期满（距最近一次失败/升档 ≥ 生效冷却）且在飞清零才升一档；
  升档后窗口内又失败退回原档重计时，连续 3 次升档失败生效冷却翻倍（5→10→20 分钟封顶）。
- 复读页补救链 remediate_length_page：rich_layout_recognition 单页重发 → 200 DPI PNG 单页重发 →
  转正整页 / 上下两条 / 红通道那一条（region_rescue）→ 删废字兜底（incomplete=True，半页胜过空页）→
  全败返回 None。重发在前：复读循环点之前的文本实测只有半页，重发才拿得到整页。补救请求走同一客户端/端点/
  两字段，限并发 3（主批 12 + 3 = 账号上限 15），429/传输错只算本步失败：不抛、不记降级。
- 所有请求走 httpx.AsyncClient(trust_env=False) 直连：dev 进程继承 shell 代理变量，不得走代理。
"""

import asyncio
import bisect
import io
import logging
import re
import time
import zlib
from dataclasses import dataclass
from typing import Iterator, Literal, Optional

import httpx
import pymupdf
from PIL import Image

from region_rescue import rescue_by_regions

logger = logging.getLogger(__name__)

DEFAULT_FULL_CONCURRENCY = 12
DEFAULT_DEGRADED_CONCURRENCY = 8
DEFAULT_RECOVER_MS = 300_000
DEFAULT_SHARD_MAX_MB = 40
DEFAULT_SHARD_MAX_PAGES = 200
# 单份总超时：服务端单请求上限 180s，客户端多等一截拿到确定结果（成功/失败），而不是悬挂
SHARD_TIMEOUT_S = 240.0
# 连接建立阶段单独超时：连接、读、写原本共用单份总超时；连接卡住时 15 秒内失败，不等操作系统一两百秒后才报错
CONNECT_TIMEOUT_S = 15.0
# 端点只收两个字段：purpose 与 file，多一个字段即 400
OCR_PURPOSE = "text_recognition"
# 复读页补救：版面识别重发的用途；PNG 重发渲染分辨率；补救请求并发上限（主批 12 + 3 = 账号上限 15）
LAYOUT_PURPOSE = "rich_layout_recognition"
REMEDIATE_PNG_DPI = 200
REMEDIATE_MAX_CONCURRENCY = 3
# 判定复读循环的最短片段长度：更短的重复（法条套话、表头）是正常文本，不作循环起点
REPEAT_MIN_LEN = 64
# 连续升档失败每满多少次把生效冷却翻倍一次；最多翻两倍（×4 封顶）
BACKOFF_EVERY_N_FAILED_RECOVERIES = 3
BACKOFF_MAX_DOUBLINGS = 2

Level = Literal["full", "degraded", "local"]
FailureKind = Literal["rate_limit", "unavailable"]
# 失败条目的机器可读原因（封闭集合）。kind 只分降级语义；排障要的分因（密钥无效 / 出口被拦 / 端点 5xx / 份超体积 /
# 缺页 / 档位拒发）靠 reason。新增构造失败条目的地方必须归入其一——test_online_ocr 有用例核对每一种都出现过。
FailureReason = Literal[
    "http_429",         # 429 限流
    "http_auth",        # 401 / 403：密钥无效或无权限
    "http_5xx",         # 端点服务端错误
    "http_4xx",         # 其它 4xx：份超体积（413）、请求有误等——调用方的问题
    "transport_error",  # 连接被拒 / 断开 / 读超时等传输错（另带 error = 异常类名）
    "timeout",          # 等满单份总超时（另带 timed_out=True）
    "missing_pages",    # 2xx 却少页
    "bad_json",         # 2xx 但不是合法 JSON（网关 / WAF 替换页等）
    "bad_payload",      # 2xx 的 JSON 里没有 pages 列表
    "gate_local",       # 档位已是 local，整段 / 本份没有发出
]


# ── 降级状态 ────────────────────────────────────────────────────────────────────

class DegradeState:
    """在线端点健康档位（进程级共用：所有 /ocr 请求同一份——各持一份会出现 A 降了档 B 仍按 12 发）。

    降档——只降一档、同档幂等：
    - rate_limit（HTTP 429）：full → degraded；degraded 不再降（服务是好的、只是忙）。
    - unavailable（传输错/超时/5xx/鉴权失败）：full → degraded → local；记两次才回落本机（一次抖动不至于）。
      调用方保证一次请求至多记一次（R-46，见模块说明）——即连续两个请求不可用才回落。
    effective_concurrency：full→full_concurrency、degraded→degraded_concurrency、local→0（一份都不发）。

    升档（try_recover）：距最近一次失败/升档 ≥ 生效冷却 **且** 在飞清零，才升一档（local→degraded→full）。
    - 升档后窗口内又失败 = 这次升档失败：按上面的降档规则退回（rate_limit 撞 degraded 停在 degraded——
      端点答了 429 就是活着），计时从这次失败重新起算，连续失败计数 +1。
    - 连续升档失败每满 3 次生效冷却翻倍（5→10→20 分钟封顶），端点长时间不稳时不要每 5 分钟去撞一次。
    - **计数与冷却的复位点 = 上一次升档安稳度过整个生效窗口**（期间无失败）。只在两处结算：
      record_failure（窗口外到来的新失败）与 try_recover 的成功路径（干净窗口后的下一次升档）——
      只有这两处能观察到「距升档已满窗口且期间无失败」；try_recover 返回 False 时一字不改。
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
        self.failed_recoveries = 0
        full = int(full_concurrency)
        degraded = int(degraded_concurrency)
        # R-13：根本不可用的值才拒——并发 0 份（或负数）等于一份都不发
        if full < 1:
            raise ValueError(f"full_concurrency={full_concurrency!r} 不可用：至少为 1")
        if degraded < 1:
            raise ValueError(f"degraded_concurrency={degraded_concurrency!r} 不可用：至少为 1")
        if degraded > full:
            # 降档不得放宽上限：按 full 生效并告警一次（点名两值）。不抛——「小机器只把 full 调低」是合法配置，
            # 缺省 degraded=8 会自然高过它；此时 degraded 与 full 同值，降档只是不再往上探。
            logger.warning("degraded_concurrency=%d 大于 full_concurrency=%d，按 %d 生效（降档不得放宽上限）",
                           degraded, full, full)
            degraded = full
        self.full_concurrency = full
        self.degraded_concurrency = degraded

    @staticmethod
    def now_ms() -> float:
        """状态机的时间基准：单调时钟、毫秒（与 recover_ms 同单位）。

        record_failure 的缺省时间戳与 try_recover 的入参必须出自这里——拿 time.monotonic()（秒）当入参，
        冷却会差一千倍（5 分钟变成 83 小时）。
        """
        return time.monotonic() * 1000

    def effective_concurrency(self) -> int:
        if self.level == "full":
            return self.full_concurrency
        if self.level == "degraded":
            return self.degraded_concurrency
        return 0

    def effective_recover_ms(self) -> int:
        """生效冷却 = recover_ms × 2^min(连续升档失败 // 3, 2)：5 → 10 → 20 分钟封顶。基础 recover_ms 不动。"""
        return self.recover_ms * (2 ** min(self.failed_recoveries // BACKOFF_EVERY_N_FAILED_RECOVERIES,
                                           BACKOFF_MAX_DOUBLINGS))

    def _has_failure_since_last_recovery(self) -> bool:
        return self.last_recover_at is not None and self.last_failure_at is not None \
            and self.last_failure_at > self.last_recover_at

    def _settle_last_recovery_on_failure(self, now: float) -> None:
        """一记失败到来时结算上一次升档：只有「升档后的第一记失败」才说明这次升档的成败。"""
        if self.last_recover_at is None or self._has_failure_since_last_recovery():
            return  # 没升过档 / 上一记失败已经结算过（成败已定）
        if now - self.last_recover_at < self.effective_recover_ms():
            self.failed_recoveries += 1  # 升档后窗口内又失败：这次升档失败
        else:
            self.failed_recoveries = 0  # 安稳度过整个窗口后才有失败：端点已稳，计数复位

    def record_failure(self, kind: FailureKind, now: Optional[float] = None) -> None:
        """记一次失败：先结算上一次升档的成败，刷新 last_failure_at（不降档时也刷新——冷却从最近一次失败起算），再降一档。"""
        now = self.now_ms() if now is None else now
        self._settle_last_recovery_on_failure(now)
        self.last_failure_at = now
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
        """升档：冷却期满且在飞清零 → 升一档、记下升档时刻，返回 True；否则返回 False、状态一字不改。

        Task 3 在每次取并发额度之前调用——那是唯一能观察到「在飞清零 + 冷却期满」的时机，不需要定时器。
        「等当前任务结束」= 等进程内全部在飞上传清零（inflight == 0），不是等触发失败的那一份：
        一份触发时同批其余份仍在按旧并发跑，只等那一份等于没等。
        """
        if self.level == "full" or self.inflight != 0:
            return False
        anchors = [t for t in (self.last_failure_at, self.last_recover_at) if t is not None]
        if not anchors or now - max(anchors) < self.effective_recover_ms():
            return False
        if self.last_recover_at is not None and not self._has_failure_since_last_recovery():
            self.failed_recoveries = 0  # 上一次升档后整个窗口无失败：端点已稳，计数复位（冷却随之回基础值）
        self.level = "degraded" if self.level == "local" else "full"
        self.last_recover_at = now
        return True


# ── 结果对象 ────────────────────────────────────────────────────────────────────

@dataclass
class RecognizeResult:
    """一次 recognize_pdf 的结果。

    pages：成功页 [{page, text, finish_reason}]，按页号升序；page 是文档页号 = page_offset + 份内 index。
    failed：失败区间 [{first, last, kind, reason, detail, ...}]，first/last 是该区间覆盖的文档页号（闭区间）——
    2xx 却少页时按连续缺页段合并，故一条不一定是一整份。kind 是降级语义，reason 是具体原因（FailureReason）；
    HTTP 失败另带 status，传输错另带 error（异常类名）。调用方补缺页用的两个附加字段（R-16）：
    kind == 'rate_limit' 的条目带 retry_after（Retry-After 是纯数字时为其秒数 float，缺失/HTTP-Date 为 None）；
    等满单份总超时的条目带 timed_out=True（补发无益，调用方直接落本机）；连接阶段超时（ConnectTimeout）
    与其它传输错误一样不带。
    degrade：本批记进状态机的失败种类（'unavailable' / 'rate_limit'），没记为 None——与每批 INFO 行的
    degrade= 同值。调用方据此决定补发一轮还记不记 unavailable（R-46）。
    单份失败不丢弃其它份的结果。
    """

    pages: list[dict]
    failed: list[dict]
    degrade: Optional[str] = None


def _failure(first: int, last: int, kind: str, reason: FailureReason, detail: str,
             status: Optional[int] = None) -> dict:
    """失败条目。detail 是给人看的说明，只写状态码 / 种类——不写响应体（鉴权失败时服务商会回显密钥片段）。"""
    entry = {"first": first, "last": last, "kind": kind, "reason": reason, "detail": detail}
    if status is not None:
        entry["status"] = status
    return entry


def _http_reason(status: int) -> FailureReason:
    """HTTP 状态码 → 失败原因（非 2xx 才调用）。"""
    if status == 429:
        return "http_429"
    if status in (401, 403):
        return "http_auth"
    if status >= 500:
        return "http_5xx"
    return "http_4xx"


def _retry_after_seconds(value: Optional[str]) -> Optional[float]:
    """Retry-After 只认纯数字（延迟秒数）→ float；缺失、HTTP-Date 等其它形态 → None。"""
    if value is None or not value.strip().isdigit():
        return None
    return float(value.strip())


# ── 上传用子 PDF ────────────────────────────────────────────────────────────────

# 上传给在线端点的子 PDF 里，注释按 Subtype 名白名单保留：表单字段（填写值靠它的外观显示在页面上）与会在页面上
# 留下可见笔迹的批注。其余类型整条不带——便签、Popup、文件附件、多媒体、链接，以及任何没列进来的类型
# （不认识的类型默认不带）
_UPLOAD_KEEP_SUBTYPES = frozenset({
    "Widget", "FreeText", "Ink", "Stamp", "Square", "Circle", "Line", "Polygon", "PolyLine",
    "Highlight", "Underline", "Squiggly", "StrikeOut", "Caret", "Redact",
})
# 保留下来的批注要去掉的键：批注文字 /Contents、批注人 /T、富文本 /RC、回复关系 /IRT /RT、配套的 Popup（/Popup）、
# 动作 /A /AA（含 JavaScript）、主题 /Subj、悬浮说明 /TU、各色时间戳、Popup 标题 /CA、关联文件 /AF /FS、注释名 /NM
# （标识注释用的，不是页面上显示的东西）、外部数据字典 /ExData
_UPLOAD_MARKUP_DROP_KEYS = (
    "Contents", "T", "RC", "Popup", "IRT", "RT", "A", "AA", "Subj", "M", "TU", "TM", "CreationDate", "ModDate", "CA", "AF", "FS",
    "NM", "ExData",
)
# 同上、但留下批注文字：只用于没有外观流的自由文本（见 _freetext_text_is_drawn）
_UPLOAD_MARKUP_DROP_KEYS_KEEPING_CONTENTS = tuple(key for key in _UPLOAD_MARKUP_DROP_KEYS if key != "Contents")
# 表单字段要去掉的键：字段名 /T、填写值 /V、外观 /AP 与其余绘制相关的键保留。种子值 /SV（建议值、原因…）与缺省值 /DV
# （不是显示中的值）也去掉；富文本值 /RV（填写值的富文本写法，页面上画出来的内容在外观流里）也去掉；签名域的填写值
# /V 另行换掉（见 _strip_signature_value）
_UPLOAD_FIELD_DROP_KEYS = ("Contents", "RC", "A", "AA", "TU", "TM", "M", "CreationDate", "ModDate", "AF", "FS", "SV", "DV",
                           "NM", "ExData", "RV")
# 签名域的签名值换成它：一个不带任何内容的签名字典。不置 null——MuPDF 见签名域没有签名值，会丢开它自己的外观流、
# 另生成一个只写着 SIGN 的，签章图样就从页面上消失了；签名值还在（只是空的），阅读器照旧画外观流
_UPLOAD_EMPTY_SIGNATURE = "<< /Type /Sig >>"
# 字段类型读不出一个名字来、/V 却是签名字典或签名流时抛的错：是不是签名值无从判断，这份 PDF 不上传（处理抛错就不上传）
_UPLOAD_UNREADABLE_FIELD_TYPE = "表单字段的类型读不出来，而它的填写值是一个签名字典——无从判断是不是签名值，这份 PDF 不上传"
# 上传件的表单字典只留显示字段要用的键。表单字典是 PyMuPDF 从源文档整个拷过来的，其余的键——XFA（整份表单的 XML
# 定义）、关联文件 /AF、计算顺序 /CO，以及任何没列进来的——不显示任何东西，置 null
_UPLOAD_ACROFORM_KEEP_KEYS = frozenset({"Fields", "DR", "DA", "NeedAppearances", "Q", "SigFlags"})
# 注释标志位（/F）：带 Invisible、Hidden、NoView 任一位的注释不显示。表单字段也只看它——字段标志 /Ff 里没有隐藏位
# （值 2 是 Required，必填的字段照常显示）
_ANNOT_INVISIBLE, _ANNOT_HIDDEN, _ANNOT_NO_VIEW = 0x1, 0x2, 0x20
_INDIRECT_REF_RE = re.compile(r"(\d+)\s+\d+\s+R\b")
# JPEG 图片流（/DCTDecode）里只留这三个 APP 段，按「标记码 → 载荷开头的标识」认——解码与显色要用的。其余 APPn 与
# 注释段整段删：EXIF（拍摄者、时间、GPS、缩略图）、XMP、Photoshop 图像资源、相机厂商的私有段、注释都在里面
_JPEG_KEEP_APP = {0xE0: b"JFIF\x00", 0xE2: b"ICC_PROFILE\x00", 0xEE: b"Adobe"}
# JPEG 图片流的结构读不出来时抛的错：不以 SOI 开头、该是标记的地方不是标记或只有填充字节、段长越界。读不懂的字节
# 不知道该删什么、留下了什么，这份 PDF 不上传（抛的时候在后面带上对象号）
_UPLOAD_JPEG_UNREADABLE = "图片的 JPEG 结构读不出来——哪些是附属信息无从判断，这份 PDF 不上传"
# 该读标记的地方：一串填充字节 FF 之后跟着标记码。FF 00 是扫描数据里的字节填充、不是标记；只有填充字节就到了末尾也不算
_JPEG_MARKER_RE = re.compile(rb"\xff+([^\x00\xff])")
# 扫描数据（熵编码的数据，没有长度字段）到哪里结束：在 C 层用正则找，不逐字节循环——语料里单张扫描 30 万字节、
# 单文件 956 张。命中的位置就是扫描之后那个标记的起点。哪些算标记，两种编码不一样（ITU T.81）：
# · 霍夫曼编码：FF 后面跟 00（字节填充）或 D0–D7（重启标记）的都不是标记，其余都是；
# · 算术编码：FF 后面 ≤ 8F 的都不是（解码器的 BYTEIN 遇到大于 8F 的才算碰上标记）——FF 45、FF 8F、FF 01 都是数据，
#   按霍夫曼的规则找会把第一个 FF 45 当成标记。D0–D7 同样不算：重启标记只结束一段编码数据，扫描接着往下。
# 两条都收「FF FF」：标记前可以有任意多个填充字节 FF，这串 FF 属于它后面那个标记，正则因此落在它的第一个上——
# 标记的起点就是填充字节的起点。截到这串 FF 就没有了下文的，与「该读标记的地方只有填充字节」是同一种读不出来
# （_JPEG_MARKER_RE 认不出来），不算「找不到 EOI」。正则停在重启标记上时扫描没完——见 _jpeg_scan_end。
_JPEG_SCAN_END_HUFFMAN = re.compile(rb"\xff[^\x00\xd0-\xd7]")
_JPEG_SCAN_END_ARITHMETIC = re.compile(rb"\xff[^\x00-\x8f\xd0-\xd7]")
# 帧头是这几个的，它后面的扫描是算术编码：SOF9–SOF11、SOF13–SOF15（C9–CB、CD–CF）
_JPEG_ARITHMETIC_SOF = frozenset({0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF})
# 段外出现了也不算少见的标记：其余 APPn、注释、量化表、帧头、霍夫曼表、DRI、SOS、EOI。C0–CF 里 C8（保留的 JPG）与
# CC（算术编码的条件表 DAC）不是帧头，不算——DAC 只跟着算术编码的帧头出现，那本身已经少见
_JPEG_COMMON_MARKERS = (frozenset(range(0xC0, 0xD0)) | frozenset(range(0xE0, 0xF0))
                        | {0xD9, 0xDA, 0xDB, 0xDD, 0xFE}) - {0xC8, 0xCC}


def _jpeg_scan_end(data: bytes, start: int, scan_end: re.Pattern) -> tuple[Optional[int], bool]:
    """扫描数据（没有长度字段）到哪里结束。返回 (扫描之后那个标记的起点, 扫描有没有在重启标记上续过)；到末尾也没
    遇到标记——流被截断、没有 EOI——起点返回 None。

    正则停在重启标记（D0–D7）上时扫描没完。T.81 允许任何标记前面带填充字节，重启标记也一样：`FF FF D0` 仍在扫描
    里面，它后面还是编码数据。能停在这儿只可能是重启标记前面带了填充字节——不带的话两条扫描结束的正则不会停
    （它们都把 D0–D7 排除在外）。所以从它之后接着找，直到停在一个不是重启标记的标记上；每次都越过了一个重启标记，
    不会原地打转。
    续过就是少见结构（语料里见不到），第二个返回值是 True，由调用方并入「少见」。"""
    resumed = False
    while True:
        found = scan_end.search(data, start)
        if found is None:
            return None, resumed
        marker = _JPEG_MARKER_RE.match(data, found.start())
        if marker is None or not 0xD0 <= marker.group(1)[0] <= 0xD7:  # 不是重启标记（或只剩填充字节）
            return found.start(), resumed
        resumed = True
        start = marker.end()


def _strip_jpeg_metadata(data: bytes) -> tuple[Optional[bytes], bool]:
    """去掉 JPEG 字节流里解码显色用不着的附属段与第一个 EOI 之后的字节，其余字节原样保留——不解码、不重编码，
    文件只减不增。返回 (新字节, 是否少见结构)；没有可去掉的返回 (None, 是否少见结构)。

    从 SOI 按段走到第一个 EOI：
    · APPn 与注释段只留 JFIF、ICC、Adobe 三个（_JPEG_KEEP_APP），其余整段删，扫描之间的也一样删；
    · 第一个 EOI 之后的字节截掉（另存时接在后面的缩略图、嵌入的别的文件都在那儿）。找不到 EOI——流本身被截断——
      就不截，只删段；
    · 别的段与标记一律原样保留，叫不出名字的也保留。标记前的填充字节（一串 FF）跟着它后面那个段走：段删了一起删，
      段留下就照留。
    结构读不出来——不以 SOI 开头、该是标记的地方不是标记或只有填充字节、段长越界——抛 ValueError
    （_UPLOAD_JPEG_UNREADABLE）：读不懂的字节不知道删掉了什么、留下了什么，不能发出去；调用方带上对象号上抛。

    少见结构 = 语料里见不到、剥离的正确性光靠结构保证不了的那些，调用方拿到 True 要逐张解码核对像素：帧头不是
    SOF0 / SOF1（渐进式、算术编码、无损…）、一张帧头都没有、扫描不止一张、第一张扫描之后删过段、段外出现过
    _JPEG_COMMON_MARKERS 以外的标记、扫描里有前面带填充字节的重启标记、没有 EOI。"""
    if not data.startswith(b"\xff\xd8"):
        raise ValueError(_UPLOAD_JPEG_UNREADABLE)
    end = len(data)
    pos = 2  # 下一个标记——或它前面的填充字节——的位置
    pieces = []  # 删过段才有内容：留下来的字节一截一截记着，最后一截在循环之后补；第一截从 SOI 起算
    kept_from = 0
    frame = None  # 最近一个帧头的标记码；一张都没有 = None（算少见）
    arithmetic = False
    scans = 0
    uncommon = False
    while True:
        marker = _JPEG_MARKER_RE.match(data, pos)
        if marker is None:  # 该是标记的地方不是标记；或只有填充字节就到了末尾
            raise ValueError(_UPLOAD_JPEG_UNREADABLE)
        code = marker.group(1)[0]
        body = marker.end()  # 段长的位置
        if code == 0xD9:  # EOI：图片到此为止
            kept_to = body
            break
        if code == 0x01 or 0xD0 <= code <= 0xD8:  # TEM、重启标记、SOI：单独一个标记，不带长度
            seg_end = body
        else:
            if body + 2 > end:
                raise ValueError(_UPLOAD_JPEG_UNREADABLE)
            seg_end = body + int.from_bytes(data[body:body + 2], "big")
            if not body + 2 <= seg_end <= end:  # 段长含长度字段自己：小于 2、越过末尾都读不出来
                raise ValueError(_UPLOAD_JPEG_UNREADABLE)
        if 0xE0 <= code <= 0xEF or code == 0xFE:  # APPn、注释
            identifier = _JPEG_KEEP_APP.get(code)
            if identifier is None or not data.startswith(identifier, body + 2):
                pieces.append(data[kept_from:pos])  # 从 pos 起删：标记前的填充字节跟着段一起走
                kept_from = seg_end
                uncommon = uncommon or scans > 0  # 第一张扫描之后删了段
        elif code == 0xDA:  # SOS：段头到此为止，往下直到下一个标记都是扫描数据
            scans += 1
            pos, resumed = _jpeg_scan_end(data, seg_end, _JPEG_SCAN_END_ARITHMETIC if arithmetic
                                          else _JPEG_SCAN_END_HUFFMAN)
            if pos is None:  # 到末尾也没遇到标记：流被截断、没有 EOI——不截，扫描数据留到末尾
                kept_to = end
                uncommon = True
                break
            uncommon = uncommon or resumed  # 扫描在带填充字节的重启标记上续过
            continue  # pos 是标记的起点；它前面有填充字节时，就是这串 FF 的起点
        else:
            uncommon = uncommon or code not in _JPEG_COMMON_MARKERS
            if 0xC0 <= code <= 0xCF and code not in (0xC4, 0xC8, 0xCC):  # 帧头
                frame = code
                arithmetic = code in _JPEG_ARITHMETIC_SOF
                if code not in (0xC0, 0xC1):  # 帧头不是 SOF0、SOF1（渐进式、算术编码、无损…）：出现过一处就少见，
                    uncommon = True  # 不只看最后一处——多帧的流里，后面的帧头盖不掉前面的
        pos = seg_end
    uncommon = uncommon or scans > 1 or frame is None  # 扫描不止一张、一张帧头都没有，都少见
    if pieces:
        pieces.append(data[kept_from:kept_to])
        return b"".join(pieces), uncommon
    return (None if kept_to == end else data[:kept_to]), uncommon


# JPEG 2000 图片流（/JPXDecode）带容器的（JP2 文件）里只留这四个顶层盒子：签名盒子、文件类型 ftyp、图片头 jp2h
# （尺寸、分量数、色彩空间）、码流 jp2c——解码要用的都在这里面。其余整盒删：XML（xml ）、uuid、exif、关联的别的
# 盒子或文件（asoc）、jp2i，以及任何没列进来的
_JP2_KEEP_BOXES = frozenset({b"jP  ", b"ftyp", b"jp2h", b"jp2c"})
# 图片头 jp2h 是套盒子的，里面同样只留解码要用的子盒子：ihdr（尺寸、分量数、位深）、bpcc（各分量的位深）、colr（色彩
# 空间）、pclr（调色板）、cmap（分量映射）、cdef（通道定义）。其余删——XML、uuid、不认识的也能嵌在这里面，解码器对它们
# 跳过了事，剥离时光看顶层会漏掉
_JP2_KEEP_HEADER_BOXES = frozenset({b"ihdr", b"bpcc", b"colr", b"pclr", b"cmap", b"cdef"})
# JP2 文件开头的签名盒子。带容器的 JPEG 2000 必须以它开头；不以它开头、也不以裸码流开头的，结构读不出来
_JP2_SIGNATURE = b"\x00\x00\x00\x0cjP  \x0d\x0a\x87\x0a"
# JPEG 2000 图片流的结构读不出来时抛的错：不以裸码流或签名盒子开头、盒子头不完整、盒子长度不合法（顶层盒子与图片头
# 里的子盒子都算）。读不懂的字节不知道该删什么、留下了什么，这份 PDF 不上传（抛的时候在后面带上对象号）
_UPLOAD_JP2_UNREADABLE = "图片的 JPEG 2000 结构读不出来——哪些是附属信息无从判断，这份 PDF 不上传"


def _jp2_boxes(data: bytes, start: int, end: int) -> Iterator[tuple[int, int, int, bytes]]:
    """data[start:end] 这一段里的盒子，按先后逐个给出：(盒子起点, 载荷起点, 盒子终点, 类型)。只记位置，不拷贝载荷、
    不攒列表——盒子数不受上传大小限制，攒成列表的话几十万个 8 字节小盒子能把内存放大几十倍，在逐张核对的
    大小预检之前就把进程吃掉。

    顶层盒子与图片头 jp2h 里面的子盒子是同一个格式、同一种走法——四字节长度（含头部 8 字节）、四字节类型、载荷；
    长度写 1 是 64 位长度（整盒长度在类型后面的 8 字节里，头部共 16 字节），写 0 的直到这一段的末尾 end：顶层是
    文件末尾，子盒子是 jp2h 的结尾。结构读不出来（盒子头不完整、长度小于头部长度或越过 end）抛
    ValueError（_UPLOAD_JP2_UNREADABLE）。"""
    pos = start
    while pos < end:
        if pos + 8 > end:  # 盒子头不完整
            raise ValueError(_UPLOAD_JP2_UNREADABLE)
        length = int.from_bytes(data[pos:pos + 4], "big")
        if length == 1:  # 64 位长度：整盒长度（含头部）在类型后面的 8 字节里
            if pos + 16 > end:  # 64 位长度的头不完整
                raise ValueError(_UPLOAD_JP2_UNREADABLE)
            header = 16
            length = int.from_bytes(data[pos + 8:pos + 16], "big")
        else:
            header = 8
            if length == 0:  # 写 0：这个盒子直到 end
                length = end - pos
        if not header <= length <= end - pos:  # 盒子长度含头部：比头部还短、越过 end，都读不出来
            raise ValueError(_UPLOAD_JP2_UNREADABLE)
        yield pos, pos + header, pos + length, data[pos + 4:pos + 8]
        pos += length


def _jp2_kept_bytes(data: bytes, start: int, end: int, keep: frozenset) -> Optional[bytes]:
    """data[start:end] 这一段里只留 keep 里的盒子，其余整盒删。返回留下来的字节；没有可去掉的返回 None。"""
    pieces = []  # 留下来的字节一截一截记着，最后一截在循环之后补；连续删掉的子盒子之间是空截，不攒（空字节也占内存）
    dropped = False  # 删没删过——第一个子盒子就被删时截出来的也是空的，不能拿 pieces 当标记
    kept_from = start
    for box_start, _, box_end, kind in _jp2_boxes(data, start, end):
        if kind not in keep:
            dropped = True
            if kept_from < box_start:
                pieces.append(data[kept_from:box_start])
            kept_from = box_end
    if not dropped:
        return None
    pieces.append(data[kept_from:end])
    return b"".join(pieces)


def _jp2_box_header(data: bytes, box_start: int, body_start: int, length: int) -> bytes:
    """data[box_start:body_start] 这个盒子头，长度字段改成 length；32 位长度与 64 位长度各按各的写法，其余字节原样。"""
    if body_start - box_start == 16:  # 64 位长度：长度字段在类型后面
        return data[box_start:box_start + 8] + length.to_bytes(8, "big")
    return length.to_bytes(4, "big") + data[box_start + 4:body_start]


def _strip_jp2_metadata(data: bytes) -> Optional[bytes]:
    """去掉 JPEG 2000 容器（JP2 文件）里解码用不着的盒子，留下的字节原样保留——不解码、不重编码，文件只减不增。
    返回新字节；没有可去掉的返回 None。

    以 FF 4F FF 51（SOC、SIZ）开头的是裸码流，没有容器：不动，返回 None。其余必须以签名盒子开头，从它之后按盒子走
    两层：
    · 顶层只留 _JP2_KEEP_BOXES 里的四个——签名盒子、文件类型、图片头、码流，其余整盒删；
    · 图片头 jp2h 是套盒子的，里面再进一层：子盒子只留 _JP2_KEEP_HEADER_BOXES 里的六个，其余整盒删。删过之后 jp2h
      的长度字段改成新的长度——这是唯一改写的字节。
    再往里不进：码流 jp2c 里面有什么不动（码流里的注释标记也一样留着）；不在保留集里的盒子整个删掉，里面不看。
    结构读不出来——既不以裸码流开头、也不以签名盒子开头、盒子头不完整、盒子长度小于头部长度或越过所在那一层的末尾
    （顶层是文件末尾，子盒子是 jp2h 的结尾）——抛 ValueError（_UPLOAD_JP2_UNREADABLE）：读不懂的字节不知道删掉了
    什么、留下了什么，不能发出去；调用方带上对象号上抛。

    返回值不带「是否少见」：带容器的 JPEG 2000 一律是少见结构，调用方拿到新字节都要解码核对像素。"""
    if data.startswith(b"\xff\x4f\xff\x51"):  # SOC、SIZ：裸码流，没有容器
        return None
    if not data.startswith(_JP2_SIGNATURE):
        raise ValueError(_UPLOAD_JP2_UNREADABLE)
    pieces = []  # 留下来的字节一截一截记着，最后一截在循环之后补；连续删掉的盒子之间是空截，不攒（空字节也占内存）
    dropped = False  # 删没删过——全都是空截时 pieces 还是空的，不能拿它当标记
    kept_from = 0
    for box_start, body_start, box_end, kind in _jp2_boxes(data, len(_JP2_SIGNATURE), len(data)):
        # 图片头里面留下来的子盒子；None = 没有可删的（不是图片头时恒为 None）
        inside = _jp2_kept_bytes(data, body_start, box_end, _JP2_KEEP_HEADER_BOXES) if kind == b"jp2h" else None
        if kind in _JP2_KEEP_BOXES and inside is None:
            continue  # 原样留着
        dropped = True
        if kept_from < box_start:
            pieces.append(data[kept_from:box_start])
        if inside is not None:  # 图片头留着，只是里面删过子盒子：头部（长度字段已改）接留下的子盒子
            pieces.append(_jp2_box_header(data, box_start, body_start, body_start - box_start + len(inside)))
            pieces.append(inside)
        kept_from = box_end
    if not dropped:
        return None
    pieces.append(data[kept_from:])
    return b"".join(pieces)


def build_upload_pdf(doc, page_ranges) -> bytes:
    """把 doc 里的几段页重建成上传给在线端点的子 PDF：逐段追加处理，再做一次带回收的保存。

    page_ranges：[(首页下标, 末页下标)]（0-based 闭区间），按给出的顺序追加。
    上传给端点的每一份 PDF 都只能出自这里——分份（_split_doc）、main.py 第一轮的子 PDF 与复读页补救的单页子 PDF
    （main._sub_pdf）三个上传点共用，新增调用点不必记得再做一遍。
    追加完各段页之后，图片流里的附属信息也在这里去掉（见 _strip_image_stream_metadata）：读不出、核对不过同样上抛。
    处理过程中任何一步抛错都原样上抛、不返回字节：未处理的内容不得发出去（调用方会把整份文档交本机引擎）。
    不改传进来的 doc——PyMuPDF 的 insert_pdf 会顺手改源文档（表单字典、被追加页上的注释），这里原样写回（见
    _append_pages_for_upload）；所以同一份 doc 上可以连续构建任意多次，每次的内容都与第一次相同（只差保存时新生成的
    文件标识 /ID）。
    同步 CPU 操作，在事件循环线程上执行（PyMuPDF 非线程安全，见 recognize_pdf 内注）。
    """
    sub = pymupdf.open()
    try:
        for first, last in page_ranges:
            _append_pages_for_upload(sub, doc, first, last)
        _strip_image_stream_metadata(sub)
        return _save_for_upload(sub)
    finally:
        sub.close()


def _append_pages_for_upload(sub, doc, first: int, last: int) -> None:
    """追加处理：把 doc 的 [first, last] 页追加进上传用子 PDF。链接注释不带（links=0）——链接整条不在白名单里，
    保存前的处理也会把它丢掉，这里先不复制，省得白搬一遍。
    追加前后记下、写回 PyMuPDF 会顺手改掉的源文档对象（见 _remember_source_objects）：不改调用方给的 doc。"""
    written = _remember_source_objects(doc, first, last)
    try:
        sub.insert_pdf(doc, from_page=first, to_page=last, links=0)
    finally:
        _put_source_objects_back(doc, written)


def _remember_source_objects(doc, first: int, last: int) -> dict:
    """记下这一步追加会顺带改动的源文档对象，原样抄一份：{对象号: 对象源码}。

    PyMuPDF 1.28.2 的 insert_pdf 不是只读的：
    · 源文档的表单字典是间接对象时，「清空 Fields、CO，再按页回填」做在源文档上——此后同一份源文档再追加就找不到
      表单字段（分份时第 2 份起、main._sub_pdf 对同一份文档的第二次调用起都丢字段）；
    · 复制页面时把被追加页上的注释去掉 /P（所属页）与 /Popup；加载页面时还会就地修补个别注释对象。
    所以抄的是表单字典、这一段的页面对象与它们 /Annots 里的注释对象。只读对象、不加载页面；读不出来的对象
    （xref 表里登记了却打不开）不抄，写回时也就不管它。"""
    xrefs = [_referenced_xref(doc, doc.pdf_catalog(), "AcroForm")]
    for index in range(first, last + 1):
        page_xref = doc.page_xref(index)
        xrefs.append(page_xref)
        annots = _readable_key_source(doc, page_xref, "Annots")
        if annots:
            xrefs.extend(_indirect_refs(doc, annots))
    return {xref: source for xref in xrefs if xref and (source := _dict_source(doc, xref))}


def _put_source_objects_back(doc, written: dict) -> None:
    """把 _remember_source_objects 抄下来的对象写回被改动的那些；没动的不写。"""
    for xref, source in written.items():
        if doc.xref_object(xref) != source:
            doc.update_object(xref, source)


def _readable_key_source(doc, xref: int, key: str) -> Optional[str]:
    """同 _key_source，用在调用方的源文档上：残缺文件里读不出来的键当作没有，不抛。"""
    try:
        return _key_source(doc, xref, key)
    except Exception:
        return None


def _dict_source(doc, xref: int) -> Optional[str]:
    """字典对象的源码；读不出来的、不是字典的（含流对象——写回流对象的字典会把流弄坏）返回 None。"""
    try:
        if doc.xref_is_stream(xref):
            return None
        source = doc.xref_object(xref)
    except Exception:
        return None
    return source if source.startswith("<<") else None


def _save_for_upload(sub) -> bytes:
    """带回收的保存：先去掉页面上看不见的注释信息，再回收无主对象。缺省的 tobytes() 不回收——被丢掉的注释、
    被清掉的键原来指向的对象（批注正文、页面附件的文件字节…）会原样留在文件里。"""
    _strip_invisible_annotation_info(sub)
    return sub.tobytes(garbage=1)


# ── 上传用子 PDF 的图片流 ────────────────────────────────────────────────────────

# 图片流里只处理这两种图片编码。别的图片（Flate、CCITT、JBIG2 的原始数据）流里没有附属信息，不动
_IMAGE_CODECS = frozenset({"DCTDecode", "JPXDecode"})
# 图片流的 /Filter 里各道编码的名字，按斜杠取：xref_get_key 给数组值时名字之间没有空格（[/FlateDecode/DCTDecode]）
_FILTER_NAME_RE = re.compile(r"/([^\s/\[\]()<>]+)")
# 核对像素的上限：图片解出来的像素超过这么多字节（1 GiB）就核对不了、直接抛错。核对时这张图的像素在内存里最多同时
# 有三份（见 _decoded_pixels），所以判在解码之前（按图片头算一遍）——图片头报的分量数可能偏少，解码之后再按实际字节数判一遍
_UPLOAD_VERIFY_MAX_BYTES = 1 << 30
# 图片流处理各步读不出、做不了时抛的错（抛的时候在后面带上对象号）
_UPLOAD_IMAGE_WRAPPER_UNSUPPORTED = "图片流外面套着这里解不开的包装层——去掉附属信息之后没法原样写回，这份 PDF 不上传"
_UPLOAD_IMAGE_UNREADABLE = "图片流的包装层读不出来、解不开，或去掉包装层之后它的参数配不回去——去掉附属信息之后没法原样写回，这份 PDF 不上传"
_UPLOAD_IMAGE_UNDECODABLE = "图片解不出来、核对不了去掉附属信息前后的像素——画面有没有变无从知道，这份 PDF 不上传"
_UPLOAD_IMAGE_CHANGED = "图片去掉附属信息之后解出来的像素与原来不一样——这份 PDF 不上传"
_UPLOAD_IMAGE_TOO_LARGE = "图片太大、核对不了去掉附属信息前后的像素——这份 PDF 不上传"
_UPLOAD_STREAM_KIND_UNREADABLE = "一条流带着图片编码，却认不出是图片——它是什么、带没带附属信息无从判断，这份 PDF 不上传"


def _strip_image_stream_metadata(sub) -> int:
    """去掉上传用子 PDF 里每张 JPEG、JPEG 2000 图片流里的附属信息（怎么去见 _strip_jpeg_metadata、_strip_jp2_metadata），
    返回改写了几张。

    逐个对象号扫到底：页面直接引用的、Form XObject 里嵌的图片都是文档里独立的 /Subtype /Image 流对象，一样扫得到。
    先判是不是流、再读键——子 PDF 里有「号在、对象不在」的空号（源文档里指向空对象的引用，insert_pdf 原样搬过来），
    它不是流，读它的键会抛错，跳过。过了这道闸：认得出是图片的流，/Filter 读不出来就抛错（_UPLOAD_IMAGE_UNREADABLE）
    ——「读不出」包括读键读不出名字或数组，也包括源码里带着间接引用记号（[N 0 R]、[N 0 R /DCTDecode]：数组元素
    写成间接引用的提不出各道的名字，无从知道是不是按图片编码存，12-02 R-34），/DecodeParms 读键出的异常原样上抛
    ——子 PDF 是刚建出来的，流对象读不出键不该发生，发生了就不上传。不是图片的流 /Filter 读不出来（间接引用记号
    也在内）：不深究、跳过——它是不是按图片编码存的无从知道，要拦就得拦所有 /Filter 读不出的流（内容流、字体流
    都在内）。

    只处理 /Filter 里图片编码（DCTDecode / JPXDecode，缩写也认）是最后一道的 /Subtype /Image 流；别的图片（Flate、
    CCITT、JBIG2 的原始数据）流里没有附属信息，不动。图片编码之前允许没有包装层、或只有一道 Flate：别的包装层
    （ASCII85、LZW、RunLength…）这里解不开，抛错（_UPLOAD_IMAGE_WRAPPER_UNSUPPORTED，消息里带 /Filter 的源码）。
    Flate 只认 zlib 头，不带 zlib 头的不替它解、照解不开抛错（_UPLOAD_IMAGE_UNREADABLE）——替它解了，上传件里的
    画面会变（见 _inflate）。
    一条流按图片编码存、却认不出是图片（/Subtype 写成间接引用而读不出来，或者没有 /Subtype）：MuPDF 不把它当图片，
    字节却原样在子 PDF 里——抛错（_UPLOAD_STREAM_KIND_UNREADABLE）。/Subtype 写成间接引用的跟过去读一层。

    改写：流换成新字节。update_stream 会把 /Filter、/DecodeParms 删掉，再写回去（见 _rewrite_image_stream）：外面那道
    Flate 去掉时 /Filter 写成图片编码本身、/DecodeParms 收成图片编码自己的那一项；本来就没有包装层时 /Filter 的写法与
    /DecodeParms 原样。没有可去掉的、或新字节与原来的相同，不写。

    少见结构的图片（剥离的正确性光靠结构保证不了，见两个剥离函数的说明）改写前后各解码一次核对像素：对不上、解不出来、
    太大核对不了都抛错。常见结构不解码——逐张解码太贵（Spec 第 4 节量过）。

    这里判出来的错都是 ValueError、消息带对象号；读键本身出的异常（子 PDF 是刚建出来的，不该发生）原样上抛。调用方不接，
    整份文档落本机引擎。有改写时打一行 INFO。"""
    jpeg = jp2 = verified = 0
    for xref in range(1, sub.xref_length()):
        if not sub.xref_is_stream(xref):
            continue  # 不是流的跳过——空号也在其中：读它的键会抛错，而它不可能带图片字节
        kind, subtype = sub.xref_get_key(xref, "Subtype")
        if kind == "xref":  # 写成间接引用的跟过去读一层；读不出的当作不是图片——它真是按图片编码存的，下面那一道会拦
            try:
                subtype = sub.xref_object(int(subtype.split()[0]), compressed=True).strip()
            except Exception:
                subtype = None
        is_image = subtype == "/Image"
        try:
            filter_kind, filter_source = _image_filter(sub, xref)
            if _INDIRECT_REF_RE.search(filter_source):
                # 数组的元素写成间接引用（[N 0 R] 全间接、[N 0 R /DCTDecode] 混合）：提不出各道的名字、或提出来
                # 的对不上真实的道数——是不是按图片编码存无从知道，按读不出抛错（12-02 R-34；全间接会被当作
                # 不是 JPEG 放行、JPEG 连附属段原样外发，混合靠剥离函数对非 SOI 字节抛错碰巧兜住）。正则沿用
                # _indirect_refs 扫对象引用的那个。放在 try 里：不是图片的流照下面「/Filter 读不出来」的口径跳过
                raise ValueError(f"{_UPLOAD_IMAGE_UNREADABLE}（对象号 {xref}，/Filter {filter_source}）")
        except ValueError:
            if is_image:
                raise
            continue  # 不是图片的流不深究：它读不出 /Filter，无从知道是不是按图片编码存的；要拦就得拦所有 /Filter 读不出的流
        names = tuple(_full_filter_name(name) for name in _FILTER_NAME_RE.findall(filter_source))
        image_coded = [name in _IMAGE_CODECS for name in names]  # 各道编码是不是图片编码
        if not any(image_coded):
            continue  # 不是 JPEG、JPEG 2000：流里没有附属信息，不动
        if not is_image:
            raise ValueError(f"{_UPLOAD_STREAM_KIND_UNREADABLE}（对象号 {xref}）")
        if not image_coded[-1] or names[:-1] not in ((), ("FlateDecode",)):
            # 图片编码不是最后一道，或它前面不是「没有」也不是「只有一道 Flate」
            raise ValueError(f"{_UPLOAD_IMAGE_WRAPPER_UNSUPPORTED}（对象号 {xref}，/Filter {filter_source}）")
        codec = names[-1]
        data = sub.xref_stream_raw(xref)
        if len(names) == 2:
            data = _inflate(data, xref)
        new, uncommon = _stripped_image(codec, data, xref)
        if new is None or new == data:
            continue  # 没有可去掉的，或去掉之后字节没变：不写回、不计数、不核对
        before = _decoded_pixels(sub, xref) if uncommon else None
        parms_kind, parms_value = sub.xref_get_key(xref, "DecodeParms")
        _rewrite_image_stream(sub, xref, new, names, filter_kind, filter_source, parms_kind, parms_value)
        if uncommon:
            if _decoded_pixels(sub, xref) != before:
                raise ValueError(f"{_UPLOAD_IMAGE_CHANGED}（对象号 {xref}）")
            verified += 1
        if codec == "DCTDecode":
            jpeg += 1
        else:
            jp2 += 1
    if jpeg or jp2:
        logger.debug("[online-ocr] upload images stripped jpeg=%d jp2=%d verified=%d", jpeg, jp2, verified)
    return jpeg + jp2


def _stripped_image(codec: str, data: bytes, xref: int) -> tuple:
    """纯函数 _strip_jpeg_metadata / _strip_jp2_metadata 用在一段图片字节上的结果：(新字节或 None, 是否少见结构)。
    带容器的 JPEG 2000 一律算少见结构——只要拿到新字节就要核对像素。结构读不出来的 ValueError 原样上抛，
    在消息后面带上对象号。"""
    try:
        if codec == "DCTDecode":
            return _strip_jpeg_metadata(data)
        new = _strip_jp2_metadata(data)
        return new, new is not None
    except ValueError as exc:
        raise ValueError(f"{exc}（对象号 {xref}）") from exc


def _image_filter(sub, xref: int) -> tuple:
    """流的 /Filter：(种类, 源码)。种类是 null（没有包装层）、name 或 array；写成间接引用的跟过去读一层。
    读不出名字或数组的（别的类型、所指对象打不开、所指不是名字也不是数组）抛 ValueError（_UPLOAD_IMAGE_UNREADABLE）。"""
    kind, value = sub.xref_get_key(xref, "Filter")
    if kind == "xref":
        value = _referred_source(sub, xref, value)
        kind = "array" if value.startswith("[") else "name" if value.startswith("/") else "unreadable"
    if kind not in ("null", "name", "array"):
        raise ValueError(f"{_UPLOAD_IMAGE_UNREADABLE}（对象号 {xref}）")
    return kind, value


def _referred_source(doc, xref: int, value: str) -> str:
    """xref_get_key 给的间接引用（形如 "12 0 R"）所指对象的源码（去掉首尾空白）。所指对象打不开的抛 ValueError
    （_UPLOAD_IMAGE_UNREADABLE）；xref 是引用所在的对象号，用在消息里。MuPDF 把「所指是空对象」也报成打不开，分不开，
    一并当读不出。"""
    try:
        return doc.xref_object(int(value.split()[0]), compressed=True).strip()
    except Exception as exc:
        raise ValueError(f"{_UPLOAD_IMAGE_UNREADABLE}（对象号 {xref}）") from exc


def _full_filter_name(name: str) -> str:
    """PDF 允许的缩写补全：DCT… → DCTDecode、JPX… → JPXDecode、Fl / Flate… → FlateDecode；别的编码原样。"""
    if name.startswith(("DCT", "JPX")):
        return name[:3] + "Decode"
    if name == "Fl" or name.startswith("Flate"):
        return "FlateDecode"
    return name


def _inflate(data: bytes, xref: int) -> bytes:
    """图片编码外面那一道 Flate 解开——只认 zlib 头。解不开抛 ValueError（_UPLOAD_IMAGE_UNREADABLE），原始异常挂在
    __cause__ 上。

    不带 zlib 头的 Flate 流（裸 deflate）这里不替它解，照解不开处理：它不合规范，MuPDF 自己解不开（zlib error:
    incorrect header check），那张图在源文档里渲染出来是一片空白。替它解开、去掉包装层之后，上传件里这张图就变成
    能解的，画面与源文档里不一样——它是常见结构，不核对像素，这个变化拦不住。所以宁可整份文档落本机引擎。"""
    try:
        return zlib.decompress(data)
    except zlib.error as exc:
        raise ValueError(f"{_UPLOAD_IMAGE_UNREADABLE}（对象号 {xref}）") from exc


def _rewrite_image_stream(sub, xref: int, data: bytes, names: tuple, filter_kind: str, filter_source: str,
                          parms_kind: str, parms_value: str) -> None:
    """把图片流换成新字节 data，再把 update_stream 删掉的 /Filter、/DecodeParms 写回去。names 是原来各道编码补全之后的
    名字（最后一道是图片编码）；filter_kind、filter_source、parms_kind、parms_value 是调用方在 update_stream 之前读下来的原值。

    没有包装层要去（names 只有一道）：/Filter 是名字的写成图片编码的全名（缩写补全，意思不变）；/Filter 是只含图片编码的
    单元素数组的，连 /DecodeParms 的配法一起原样写回——解码器不一定把「单元素数组 + 一个字典」当作「名字 + 一个字典」
    （MuPDF 就不理会前一种写法的 /DecodeParms），换一种写法画面可能跟着变，而这是常见结构、不核对像素。
    有包装层要去（names 是 Flate、图片编码两道）：/Filter 写成图片编码本身，/DecodeParms 收成图片编码自己的那一项
    （见 _single_filter_decode_parms）。"""
    filter_value = f"/{names[-1]}"
    if len(names) == 2:
        parms_kind, parms_value = _single_filter_decode_parms(sub, xref, len(names), parms_kind, parms_value)
    elif filter_kind == "array":
        filter_value = filter_source
    sub.update_stream(xref, data, compress=False)
    sub.xref_set_key(xref, "Filter", filter_value)
    if parms_kind != "null":
        sub.xref_set_key(xref, "DecodeParms", parms_value)


def _single_filter_decode_parms(sub, xref: int, filter_count: int, parms_kind: str, parms_value: str) -> tuple:
    """外面的包装层去掉之后，图片编码的 /DecodeParms 该写成什么：(种类, 源码)；没有返回 ("null", "null")。

    原来的 /Filter 是数组、图片编码是最后一道（第 filter_count 道）：它的那一项按位置数，是 /DecodeParms 数组的第
    filter_count 项——字典源码或 null，写回这一项（MuPDF 就这么配；数组项数与编码道数对不上的畸形写法，取最后一项会张冠
    李戴）。数组写在别的对象里的跟过去读一层。数组比编码的道数短：图片编码没有自己的一项，不写。有包装层却根本没有
    /DecodeParms：不写。/DecodeParms 不是数组（一个字典、别的值，或者所指读不出）：对不上哪一项是图片编码的；图片编码
    那一项不是字典也不是 null：都抛 ValueError（_UPLOAD_IMAGE_UNREADABLE）。"""
    if parms_kind == "null":
        return parms_kind, parms_value
    if parms_kind == "xref":
        parms_kind, parms_value = "array", _referred_source(sub, xref, parms_value)
    if parms_kind != "array" or not parms_value.startswith("["):
        raise ValueError(f"{_UPLOAD_IMAGE_UNREADABLE}（对象号 {xref}）")
    try:
        items = _array_items(parms_value)
    except (IndexError, ValueError) as exc:
        raise ValueError(f"{_UPLOAD_IMAGE_UNREADABLE}（对象号 {xref}）") from exc
    if len(items) < filter_count:
        return "null", "null"  # 数组比编码的道数短：图片编码没有自己的一项
    own = items[filter_count - 1]
    if own == "null":
        return "null", "null"
    if not (own.startswith("<<") and own.endswith(">>")):
        raise ValueError(f"{_UPLOAD_IMAGE_UNREADABLE}（对象号 {xref}）")
    return "dict", own


def _array_items(source: str) -> tuple:
    """以 [ 开头的数组源码里最外层的各项（原样一段段源码）；空数组返回空元组。xref_get_key 给的数组源码里记号之间多半
    没有空格（[null<</ColorTransform 1>>]），按 PDF 语法切，不按空白切。"""
    items = []
    pos = 1
    while source[pos] != "]":
        start = _skip_spaces(source, pos)
        pos = _pdf_object_end(source, start)
        items.append(source[start:pos])
    return tuple(items)


def _pdf_object_end(source: str, pos: int) -> int:
    """source[pos:] 起是一个 PDF 对象（pos 处不是空白）：字典、数组、字符串、十六进制串，或者名字、数字、关键字这样的
    单个记号。返回它的末尾位置（不含）。字典里是成对的对象、数组里是一串对象，所以递归。源码残缺时下标越界（IndexError）。"""
    char = source[pos]
    if char == "<" and source.startswith("<<", pos):  # 字典
        pos += 2
        while not source.startswith(">>", pos):
            pos = _pdf_object_end(source, _skip_spaces(source, pos))
        return pos + 2
    if char == "[":  # 数组
        pos += 1
        while source[pos] != "]":
            pos = _pdf_object_end(source, _skip_spaces(source, pos))
        return pos + 1
    if char == "(":  # 字符串：反斜杠转义下一个字符；括号成对出现时不当作字符串的结尾
        depth = 1
        pos += 1
        while depth:
            char = source[pos]
            pos += 1
            if char == "\\":
                pos += 1
            elif char == "(":
                depth += 1
            elif char == ")":
                depth -= 1
        return pos
    if char == "<":  # 十六进制串
        return source.index(">", pos) + 1
    end = pos + 1  # 名字、数字、关键字：到空白或结构符号为止
    while end < len(source) and not source[end].isspace() and source[end] not in "[]<>()/":
        end += 1
    return end


def _skip_spaces(source: str, pos: int) -> int:
    while pos < len(source) and source[pos].isspace():
        pos += 1
    return pos


def _decoded_pixels(sub, xref: int) -> tuple:
    """图片现在的像素：(宽, 高, 分量数, 透明通道, 像素字节)。改写前后各取一份比，核对「画面不变」。

    解码之前先按图片头算一下这次解出来有多大（宽 × 高 × 分量数；extract_image 只读图片头、不解码）：超过 _UPLOAD_VERIFY_MAX_BYTES
    就不解码——解出来也核对不了，白占内存。这一步自己有两条规定：
    · 读图片头出错（色彩空间不认识、ICC 无效、读不出尺寸…）按「解不了」处理，抛 _UPLOAD_IMAGE_UNDECODABLE。不跳过这一步
      直接去解码：读不出尺寸的大图，解码正是要防的那一步。
    · 分量数读不准不算出错：图片头报的是图片自己的分量数，可能比解出来的少——调色板色的图报 1，解出来按基色算，是 3 路甚至
      4 路。预检按能确定的最小值算，放过去了就解码，解码之后按实际的字节数（len(samples)）那一道兜住。
    解码之后再按实际的字节数核一遍。读图片头、解码这两步的任何异常都换成 ValueError（_UPLOAD_IMAGE_UNDECODABLE），原始异常挂在
    __cause__ 上。

    解码写成 pymupdf.Pixmap(sub, xref)：经模块属性调用，用例靠替换它做探针与故障注入。

    像素字节取 .samples：它是一份拷贝，取完这份拷贝自己站着，不靠 Pixmap 对象活着。不取 samples_mv——那个视图跟着
    Pixmap 对象走，函数一返回、对象被回收，视图就不能再读了（读它抛「operation forbidden on released memoryview object」；
    拿它比大小小时不抛、只判不等）。内存：改写前取的那一份是拷贝，解码出来的图在函数返回时就回收了；改写后再取的
    那一刻，旧拷贝、新解出来的图、新拷贝同时在——一张图的像素最多三份，比完剩两份。"""
    try:
        image = sub.extract_image(xref)  # 只读图片头（宽、高、分量数），不解码
        size = image["width"] * image["height"] * image["colorspace"]
    except Exception as exc:
        raise ValueError(f"{_UPLOAD_IMAGE_UNDECODABLE}（对象号 {xref}）") from exc
    if size > _UPLOAD_VERIFY_MAX_BYTES:
        raise ValueError(f"{_UPLOAD_IMAGE_TOO_LARGE}（对象号 {xref}）")
    try:
        pixmap = pymupdf.Pixmap(sub, xref)
        samples = pixmap.samples
    except Exception as exc:
        raise ValueError(f"{_UPLOAD_IMAGE_UNDECODABLE}（对象号 {xref}）") from exc
    if len(samples) > _UPLOAD_VERIFY_MAX_BYTES:  # 解码前那道按图片头算，是能确定的最小值：调色板色的图报 1 路，解出来按基色是 3 路
        raise ValueError(f"{_UPLOAD_IMAGE_TOO_LARGE}（对象号 {xref}）")
    return pixmap.width, pixmap.height, pixmap.n, pixmap.alpha, samples


def _strip_invisible_annotation_info(sub) -> None:
    """逐页把注释列表改写成「白名单里、不带隐藏标志、不属于图层」的那些、清掉保留项上看不见的键；再把表单字典与
    字段树收口到留下的字段上。只读写对象，不加载页面。"""
    widgets = []
    for index in range(sub.page_count):
        page_xref = sub.page_xref(index)
        annots = _key_source(sub, page_xref, "Annots")
        if annots is None:
            continue
        keep = []
        for xref in _indirect_refs(sub, annots):
            subtype = _annot_subtype(sub, xref)
            if (subtype not in _UPLOAD_KEEP_SUBTYPES or _annotation_is_hidden(sub, xref)
                    or _annotation_is_in_a_layer(sub, xref)):
                continue  # 不在白名单、带隐藏标志、或属于图层：整条不带（注释对象此后无人引用，保存时回收）
            if subtype == "Widget":
                widgets.append(xref)
                drop = _UPLOAD_FIELD_DROP_KEYS
            elif subtype == "FreeText" and _freetext_text_is_drawn(sub, xref):
                drop = _UPLOAD_MARKUP_DROP_KEYS_KEEPING_CONTENTS
            else:
                drop = _UPLOAD_MARKUP_DROP_KEYS
            _null_keys(sub, xref, drop)
            keep.append(xref)
        sub.xref_set_key(page_xref, "Annots", _ref_array(keep) if keep else "null")
    _strip_field_tree(sub, widgets)


def _strip_field_tree(sub, widgets: list) -> None:
    """表单字典与字段树：先按白名单收表单字典（见 _strip_acroform）；再收字段树——追加时 PyMuPDF 把字段的上级
    字段连同它的全部 /Kids 一起带进来（含没被追加的页上的兄弟字段），这里把留下的字段和它们沿 /Parent 往上的
    上级字段清掉看不见的键，/Kids、/Fields 只留这些节点——别的页上的字段从此无人引用，保存时回收。
    签名域（自己的 /FT 是 /Sig，或沿 /Parent 继承到的 /FT 是 /Sig）的签名值 /V 换成一个空的签名字典：原先那是
    签名值——签署人、签署时间、原因、地点、联系方式、证书与厂商扩展，页面上一样都看不到；签章图样在外观流 /AP 里
    （见 _strip_signature_value）。字段类型读不出来的不猜：/FT 所指的对象打不开就抛错；读不出一个名字来（没有 /FT、
    所指是空对象或不是名字）而 /V 是签名字典、签名流的也抛错——不当作「不是签名域」留下 /V，整份不上传。
    上传件没有表单字典时什么都不做。"""
    acroform = _strip_acroform(sub)
    if not acroform:
        return
    kept = set(widgets)
    pending = list(widgets)
    while pending:
        parent = _referenced_xref(sub, pending.pop(), "Parent")
        if parent and parent != acroform and parent not in kept:
            kept.add(parent)
            pending.append(parent)
    for node in kept - set(widgets):  # 页上的字段在逐页处理时已经清过
        _null_keys(sub, node, _UPLOAD_FIELD_DROP_KEYS)
    for node in kept:
        field_type = _inherited_field_type(sub, node) or ""
        if field_type == "/Sig":
            _strip_signature_value(sub, node)
        elif not field_type.startswith("/") and _value_is_signature(sub, *sub.xref_get_key(node, "V")):
            raise ValueError(_UPLOAD_UNREADABLE_FIELD_TYPE)
    for node in kept:
        kids = _key_source(sub, node, "Kids")
        if kids is not None:
            sub.xref_set_key(node, "Kids", _ref_array(xref for xref in _indirect_refs(sub, kids) if xref in kept))
    fields = _key_source(sub, acroform, "Fields")
    if fields is not None:
        sub.xref_set_key(acroform, "Fields", _ref_array(xref for xref in _indirect_refs(sub, fields) if xref in kept))


def _strip_signature_value(doc, xref: int) -> None:
    """签名域的签名值 /V 不外发。是签名字典或签名流（直接写着的，或间接引用指着的）就换成一个空的签名字典
    （见 _UPLOAD_EMPTY_SIGNATURE）。其余按规矩是 null：没有、或显式为 null 的不动——未签名的签名域 MuPDF 画的是它自己的
    占位样子，换成空签名字典反倒让它改画外观流，与源文档画得不一样；写成字典、流以外的（畸形地写了个字符串之类，
    页面上不显示）置 null。"""
    kind, value = doc.xref_get_key(xref, "V")
    if kind == "null":
        return
    doc.xref_set_key(xref, "V", _UPLOAD_EMPTY_SIGNATURE if _value_is_signature(doc, kind, value) else "null")


def _value_is_signature(doc, kind: str, value: str) -> bool:
    """字段的填写值 /V 是不是签名字典或签名流：直接写成字典的，或写成间接引用、所指对象是字典或流的。写成字典、流以外
    的不是；间接引用所指对象打不开的也不是——它的内容带不进上传件。kind、value 是 xref_get_key(xref, "V") 的一对返回值。"""
    if kind == "xref":
        try:
            value = doc.xref_object(int(value.split()[0]), compressed=True)
        except Exception:
            return False
    return value.lstrip().startswith("<<")


def _inherited_field_type(doc, xref: int) -> Optional[str]:
    """字段类型 /FT（/Tx、/Sig……）：自己没有就沿 /Parent 取最近一级带 /FT 的上级字段的；都没有返回 None。写成间接
    引用的解一层——所指对象打不开的（xref 表里登记了却读不出来）直接抛错，不当作没有：类型读不出来就不知道 /V 是不是
    签名值，调用方不接这个异常，整份不上传。解出来不是名字的（所指是个空对象之类）原样返回，由调用方当作类型读不出。
    /Parent 成环时走到重复处为止。"""
    seen = set()
    while xref and xref not in seen:
        seen.add(xref)
        target = _referenced_xref(doc, xref, "FT")
        if target:
            return doc.xref_object(target, compressed=True).strip()
        kind, value = doc.xref_get_key(xref, "FT")
        if kind != "null":
            return value
        xref = _referenced_xref(doc, xref, "Parent")
    return None


def _strip_acroform(sub) -> int:
    """上传件的表单字典只留显示字段要用的键（_UPLOAD_ACROFORM_KEEP_KEYS），其余置 null；返回表单字典的对象号，
    上传件没有表单字典返回 0。字典直接写在目录里时先改成间接对象再改键。"""
    catalog = sub.pdf_catalog()
    kind, value = sub.xref_get_key(catalog, "AcroForm")
    acroform = _valid_xref(sub, int(value.split()[0])) if kind == "xref" else 0
    if not acroform:
        if kind == "null":
            return 0
        acroform = sub.get_new_xref()
        sub.update_object(acroform, value)
        sub.xref_set_key(catalog, "AcroForm", f"{acroform} 0 R")
    _null_keys(sub, acroform, [key for key in sub.xref_get_keys(acroform) if key not in _UPLOAD_ACROFORM_KEEP_KEYS])
    return acroform


def _annotation_is_hidden(doc, xref: int) -> bool:
    """注释在页面上不显示：注释标志 /F 带 Invisible、Hidden、NoView 任一位。这样的注释整条不带——隐藏的自由文本
    文字画在外观流里，隐藏的表单字段填写值与外观流都在，去掉几个键拦不住。"""
    return bool(_annot_flags(doc, xref) & (_ANNOT_INVISIBLE | _ANNOT_HIDDEN | _ANNOT_NO_VIEW))


def _annotation_is_in_a_layer(doc, xref: int) -> bool:
    """注释对象带 /OC：属于某个图层（可选内容组），或图层成员字典。这样的注释与表单字段整条不带——不论 /OC 指图层
    还是成员字典、不论图层开没开。不判断图层可见性：图层配置（OCProperties）在文档目录上，不跟着页走，上传件里没有
    判断的依据；而关闭的图层里的注释在源页面上不显示，照留的话到了阅读器那里就显示出来了。/OC 显式写成 null 的等于没有。"""
    return doc.xref_get_key(xref, "OC")[0] != "null"


def _annot_flags(doc, xref: int) -> int:
    """注释标志 /F 的整数值；没有、或读不出整数的（写成间接引用的解一层）算 0——等于「没有不显示的标志」。"""
    target = _referenced_xref(doc, xref, "F")
    if target:
        try:
            return int(doc.xref_object(target, compressed=True).strip())
        except Exception:
            return 0
    kind, value = doc.xref_get_key(xref, "F")
    return int(value) if kind == "int" else 0


def _freetext_text_is_drawn(doc, xref: int) -> bool:
    """没有外观流的自由文本：页面上显示的就是 /Contents 这段文字（阅读器现画），这段要留。有外观流的，显示的是
    外观流里的内容，/Contents 照样去掉。带隐藏标志的到不了这里——整条不带（见 _annotation_is_hidden）。"""
    return doc.xref_get_key(xref, "AP")[0] == "null"


def _annot_subtype(doc, xref: int) -> Optional[str]:
    """注释的 Subtype 名（不带斜杠）。写成间接引用的解一层；取不到返回 None——等于不在白名单里，整条不带。"""
    target = _referenced_xref(doc, xref, "Subtype")
    if target:
        value = doc.xref_object(target, compressed=True).strip()
    else:
        value = doc.xref_get_key(xref, "Subtype")[1]
    return value[1:] if value.startswith("/") else None


def _key_source(doc, xref: int, key: str) -> Optional[str]:
    """对象某个键的值的源码：复合值（数组、字典）给源码，间接引用给所指对象的源码；键不存在（null）返回 None。"""
    target = _referenced_xref(doc, xref, key)
    if target:
        return doc.xref_object(target, compressed=True)
    kind, value = doc.xref_get_key(xref, key)
    return None if kind == "null" else value


def _referenced_xref(doc, xref: int, key: str) -> int:
    """对象某个键是间接引用时返回所指的对象号（越出对象表的算没有）；其余返回 0。"""
    kind, value = doc.xref_get_key(xref, key)
    if kind == "xref":
        return _valid_xref(doc, int(value.split()[0]))
    return 0


def _indirect_refs(doc, source: str) -> list:
    """源码串里全部间接引用的对象号；越出对象表的引用（残缺文件里的悬空引用）丢掉——读它会抛错，所指的东西也并不存在。"""
    limit = doc.xref_length()
    return [number for number in (int(match.group(1)) for match in _INDIRECT_REF_RE.finditer(source)) if 0 < number < limit]


def _valid_xref(doc, number: int) -> int:
    """在对象表范围内的对象号原样返回，越界的返回 0。"""
    return number if 0 < number < doc.xref_length() else 0


def _null_keys(doc, xref: int, keys) -> None:
    """把对象上实际存在的这些键置 null（置 null 即删除）；没有的键不写。"""
    present = set(doc.xref_get_keys(xref))
    for key in keys:
        if key in present:
            doc.xref_set_key(xref, key, "null")


def _ref_array(xrefs) -> str:
    return "[" + " ".join(f"{xref} 0 R" for xref in xrefs) + "]"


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
    """在已打开的 doc 上切分，返回 [(首页下标, 末页下标, 子 PDF 字节)]，下标 0-based 闭区间。
    每份都经 build_upload_pdf 重建。"""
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
            data = build_upload_pdf(doc, [(start, start + take - 1)])
            if len(data) <= max_bytes or take == 1:
                break
            take = max(1, min(take - 1, int(take * max_bytes / len(data) * 0.95)))
        shards.append((start, start + take - 1, data))
        start += take
    return shards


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


class _SlotGate:
    """固定上限的在飞闸（复读页补救请求限并发 3）。

    不用 asyncio.Semaphore：后者首次争用即绑定事件循环，客户端跨多个事件循环复用（单测多次 asyncio.run）
    会报绑错循环——同 _TierGate，每次等待新建 Future、唤醒后重读在飞数。用法：async with gate: ...
    """

    def __init__(self, limit: int) -> None:
        self.limit = max(1, int(limit))
        self.inflight = 0
        self._waiters: list[asyncio.Future] = []

    async def __aenter__(self) -> "_SlotGate":
        while self.inflight >= self.limit:
            waiter = asyncio.get_running_loop().create_future()
            self._waiters.append(waiter)
            try:
                await waiter
            except asyncio.CancelledError:
                if waiter in self._waiters:
                    self._waiters.remove(waiter)
                raise
        self.inflight += 1
        return self

    async def __aexit__(self, *exc_info) -> None:
        self.inflight -= 1
        waiters, self._waiters = self._waiters, []
        for waiter in waiters:  # 唤醒全部：各自重读在飞数，额度不够的再睡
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
        self._remediate_gate = _SlotGate(REMEDIATE_MAX_CONCURRENCY)
        # 显式建传输层再注入：缺省 AsyncHTTPTransport(trust_env=False)；测试注入 MockTransport。
        # 两层都 trust_env=False：客户端层不读环境代理变量，传输层不读环境 CA 包——dev 进程继承 shell 代理，必须直连。
        self._transport = (
            transport if transport is not None else httpx.AsyncHTTPTransport(trust_env=False)
        )
        self._http = httpx.AsyncClient(
            transport=self._transport, trust_env=False,
            timeout=httpx.Timeout(self._timeout_s, connect=CONNECT_TIMEOUT_S),
        )

    async def _post_ocr(self, purpose: str, filename: str, data: bytes, content_type: str) -> httpx.Response:
        """POST 端点：multipart 恰好两个字段（purpose、file）+ Bearer 鉴权；超时抛 asyncio.TimeoutError、
        传输错抛 httpx.HTTPError，由调用方归类。主批分片与复读页补救重发共用这一处，保证两条路径同形。"""
        return await asyncio.wait_for(
            self._http.post(
                self._base_url,
                data={"purpose": purpose},
                files={"file": (filename, data, content_type)},
                headers={"Authorization": f"Bearer {self._api_key}"},
            ),
            self._timeout_s,
        )

    async def aclose(self) -> None:
        """关闭底层连接池（进程 shutdown 时调用）。"""
        await self._http.aclose()

    async def recognize_pdf(self, content: bytes, page_offset: int = 0, *,
                            record_unavailable: bool = True) -> RecognizeResult:
        """识别一段 PDF：内部分片、并发上传、汇总为 RecognizeResult。

        单份失败只记入 failed，不影响其它份；只有整段无法进行（非法/加密 PDF）才抛 ValueError。
        档位已是 local 时一份都不发，整段记一条 failed 交调用方走本机。
        record_unavailable=False（R-46）：本批的 unavailable 证据不记进状态机（rate_limit 照记）——调用方给
        同一请求的补发一轮用：第一轮已记过 unavailable，补发不再记。
        """
        started = time.monotonic()
        doc = _open_pdf(content)
        try:
            total = len(doc)
            if total == 0:
                return RecognizeResult([], [])
            if self.state.effective_concurrency() <= 0:
                entry = _failure(page_offset, page_offset + total - 1, "unavailable", "gate_local",
                                 "在线档位为 local（已回落本机），整段未向在线端点发送")
                self._log_failures([entry], None)
                return RecognizeResult([], [entry])
            # 切分是同步 CPU 操作（insert_pdf + 注释处理 + tobytes）。PyMuPDF 非线程安全，本服务全部 PyMuPDF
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
        degrade_kinds: set[str] = set()
        unexpected: Optional[BaseException] = None
        for item in results:
            if isinstance(item, BaseException):
                # 非预期异常（代码 bug）：不冒充「端点不可用」，汇总完其余份的真实证据后原样上抛
                if unexpected is None:
                    unexpected = item
                continue
            shard_pages, shard_failed, degrade_kind = item
            pages.extend(shard_pages)
            failed.extend(shard_failed)
            if degrade_kind is not None:
                degrade_kinds.add(degrade_kind)
        recorded_kind = self._record_batch_failure(degrade_kinds, record_unavailable)
        # 每批一行、只有计数与耗时（不记页文本/密钥/请求头）：冒烟与排障靠它看到「在线份数」——份数只有这里知道
        logger.info("[online-ocr] batch shards=%d(在线份数) pages=%d failed=%d degrade=%s level=%s elapsed=%.1fs",
                    len(shards), len(pages), len(failed), recorded_kind or "none", self.state.level,
                    time.monotonic() - started)
        if failed:
            self._log_failures(failed, recorded_kind)
        if unexpected is not None:
            raise unexpected
        pages.sort(key=lambda page: page["page"])  # 各份乱序返回，按文档页号归位
        return RecognizeResult(pages, failed, degrade=recorded_kind)

    def _log_failures(self, failed: list, recorded_kind: Optional[str]) -> None:
        """有失败的一批补一行告警：失败条数、按 reason 的计数、本批记下的降级种类、当前档位。

        计数之外只带排障要用的三类细节（HTTP 状态码、传输错的异常类名、缺页的页数）。不带响应体——鉴权失败时
        服务商的错误体会回显密钥片段；也不带页文本、请求头。
        """
        parts = []
        for reason in sorted({entry["reason"] for entry in failed}):
            entries = [entry for entry in failed if entry["reason"] == reason]
            parts.append(f"{reason}={len(entries)}{_reason_detail(entries)}")
        logger.warning("[online-ocr] batch failures failed=%d %s degrade=%s level=%s",
                       len(failed), " ".join(parts), recorded_kind or "none", self.state.level)

    def _record_batch_failure(self, degrade_kinds: set, record_unavailable: bool) -> Optional[str]:
        """R-9：降级按批记、批结束记、至多一次（unavailable 降得深，二者都有时记它）。返回本批记下的种类，没记为 None。

        同批多份同时失败往往是一次网络抖动——按份记会让一批之内连降两档直落 local，再被 5 分钟冷却
        锁在本机。其它 4xx/畸形 2xx/缺页 2xx/闸门拒发不在 degrade_kinds 里：不是端点不健康的证据。
        record_unavailable=False（R-46）：unavailable 证据不记、只看 rate_limit——补发一轮不替同一请求重复计证。
        """
        kind = ("unavailable" if "unavailable" in degrade_kinds and record_unavailable
                else "rate_limit" if "rate_limit" in degrade_kinds else None)
        if kind is not None:
            self.state.record_failure(kind)
        return kind

    async def _upload_shard(self, data: bytes, first: int, last: int) -> tuple[list[dict], list[dict], Optional[str]]:
        # 取额度即计在飞（begin_upload）；额度为 0（local）时不发请求——档位已 local，此失败不计入降级
        if not await self._gate.acquire():
            return [], [_failure(first, last, "unavailable", "gate_local",
                                 "在线档位降为 local（回落本机），本份未发送")], None
        try:
            return await self._send_shard(data, first, last)
        finally:
            self._gate.release()  # end_upload，并唤醒排队的份重读档位

    async def _send_shard(self, data: bytes, first: int, last: int) -> tuple[list[dict], list[dict], Optional[str]]:
        """返回 (成功页, 失败条目, 计入降级的种类|None)。种类由 recognize_pdf 按批汇总后记一次（R-9）。"""
        filename = f"shard-{first:04d}-{last:04d}.pdf"
        try:
            response = await self._post_ocr(OCR_PURPOSE, filename, data, "application/pdf")
        except asyncio.TimeoutError:
            return self._endpoint_failure(first, last, "unavailable", "timeout",
                                          f"单份上传超时（>{self._timeout_s:g}s）", timed_out=True)
        except httpx.HTTPError as exc:
            return self._endpoint_failure(first, last, "unavailable", "transport_error",
                                          f"传输错误 {type(exc).__name__}: {exc}".rstrip(),
                                          error=type(exc).__name__)

        # detail 只写状态码（429 附 Retry-After 原值），不带响应体
        status = response.status_code
        reason = _http_reason(status)
        detail = f"HTTP {status}"
        if status == 429:
            retry_after = response.headers.get("Retry-After")
            return self._endpoint_failure(first, last, "rate_limit", reason,
                                          detail + (f"（Retry-After={retry_after}）" if retry_after else ""),
                                          status=status, retry_after=_retry_after_seconds(retry_after))
        if status in (401, 403) or status >= 500:
            return self._endpoint_failure(first, last, "unavailable", reason, detail, status=status)
        if not 200 <= status < 300:
            # 其它 4xx（400 多了字段 / 413 份超体积 等）：请求本身有误，是调用方的 bug，
            # 不是「端点不可用」的证据——记失败但不计入降级。鉴权失败/5xx/传输错才计入。
            return [], [_failure(first, last, "unavailable", reason, detail, status=status)], None
        pages, failed = self._parse_response(response, first, last)
        return pages, failed, None

    def _parse_response(self, response: httpx.Response, first: int, last: int) -> tuple[list[dict], list[dict]]:
        try:
            payload = response.json()
        except ValueError:
            return [], [_failure(first, last, "unavailable", "bad_json", "响应不是合法 JSON")]
        entries = payload.get("pages") if isinstance(payload, dict) else None
        if not isinstance(entries, list) or not all(isinstance(entry, dict) for entry in entries):
            return [], [_failure(first, last, "unavailable", "bad_payload", "响应缺少 pages 列表")]

        count = last - first + 1
        pages: list[dict] = []
        returned = set()
        for position, entry in enumerate(entries):
            index = entry.get("index")
            if not isinstance(index, int) or index < 0:
                index = position  # 响应缺 index：按位置回位
            if index >= count:
                continue  # 超出本份页数的条目不对应文档任何一页，丢弃
            text = entry.get("text")
            if not isinstance(text, (str, type(None))):
                continue  # 页文本不是字符串（数字/列表…）：按「未返回」处理，计入下面的缺页区间，不外传
            returned.add(index)
            pages.append({
                "page": first + index,
                "text": "" if text is None else text,
                "finish_reason": entry.get("finish_reason"),
            })
        # 2xx 却少页：端点有响应、不算不可用（不计入降级），但缺的页必须报出来交调用方补，不得静默丢
        missing = [i for i in range(count) if i not in returned]
        failed = [
            _failure(first + run_first, first + run_last, "unavailable", "missing_pages",
                     f"响应缺页（本份 {count} 页仅回 {len(returned)} 页）")
            for run_first, run_last in _runs(missing)
        ]
        return pages, failed

    def _endpoint_failure(self, first: int, last: int, kind: str, reason: FailureReason, detail: str,
                          **fields) -> tuple[list[dict], list[dict], str]:
        """端点不健康的证据（传输错/超时/429/5xx/鉴权失败）：带上种类返回，由 recognize_pdf 按批汇总记一次（R-9）。
        fields 是并入失败条目的附加字段（status、429 的 retry_after、超时的 timed_out、传输错的 error）。"""
        entry = _failure(first, last, kind, reason, detail)
        entry.update(fields)
        return [], [entry], kind


def _runs(indices: list[int]) -> list[tuple]:
    """把升序下标列表合并成连续区间 [(首, 末)]，闭区间。"""
    runs: list = []
    for index in indices:
        if runs and runs[-1][1] == index - 1:
            runs[-1][1] = index
        else:
            runs.append([index, index])
    return [(first, last) for first, last in runs]


def _reason_detail(entries: list) -> str:
    """告警行里同一原因各条目的方括号细节（空串 = 没有）：HTTP 失败列状态码、传输错列异常类名（按出现顺序
    去重），缺页给缺的页数。只有这些——不带响应体。entries 是同一 reason 的条目。"""
    if all("status" in entry for entry in entries):
        values = (entry["status"] for entry in entries)
    elif all("error" in entry for entry in entries):
        values = (entry["error"] for entry in entries)
    elif entries[0]["reason"] == "missing_pages":
        return f"[{sum(entry['last'] - entry['first'] + 1 for entry in entries)}页]"
    else:
        return ""
    return "[" + ",".join(dict.fromkeys(str(value) for value in values)) + "]"


# ── 复读页补救 ──────────────────────────────────────────────────────────────────
#
# 端点偶发对某页「复读」：同一段文字反复输出直到撞上输出上限（finish_reason=length）；原样重发无效，
# 要换输入形态重试。补救链：两次重发在前（拿到「finish_reason=stop 且去空白后非空」即止），都不成再转正整页、
# 切上下两条分开发；删废字只在前面全不成时兜底；全败返回 None，调用方把这一页落本机引擎。


def find_repeat_loop_start(text: str, min_len: int = REPEAT_MIN_LEN) -> Optional[int]:
    """定位复读循环起点：返回最小的 c 使 text[c:c+L] == text[c+L:c+2L]（L ≥ min_len）；无则 None。纯函数。

    text = 真实前缀 + 循环段 × N 时返回 len(前缀)。做法：先建 min_len 长 n-gram → 出现位置索引，
    再按首现位置 c 升序找第二个出现处 q（q ≥ c + min_len），核对整段 text[c:c+L] == text[q:q+L]。
    循环段本身短于 min_len 时（如 30 字一句反复），n-gram 跨周期仍能在 q = c + k×周期 处命中；
    法条套话、表头这类短重复因不足 min_len 不算循环；同一段话隔开重复（非紧邻）整段核对不上。
    """
    n = len(text)
    if n < 2 * min_len:
        return None
    index: dict[str, list[int]] = {}
    for j in range(n - min_len + 1):
        index.setdefault(text[j:j + min_len], []).append(j)
    for c in range(n - 2 * min_len + 1):
        positions = index[text[c:c + min_len]]
        for q in positions[bisect.bisect_left(positions, c + min_len):]:
            length = q - c
            if text[c:c + length] == text[q:q + length]:
                return c
    return None


def trim_repeat_loop(text: str, min_len: int = REPEAT_MIN_LEN) -> str:
    """删废字：在循环起点截断、保留真实前缀；找不到循环原样返回。纯函数。"""
    start = find_repeat_loop_start(text, min_len)
    return text if start is None else text[:start]


# rich_layout_recognition 输出的标注前缀：<｜ref｜>类型<｜/ref｜><｜box｜>坐标<｜/box｜>
# （竖线是全角 ｜；正则逐位兼容半角 |）。先摘完整配对，再清残留的孤立标签（至少带一根竖线才算标记）。
_LAYOUT_MARKUP_PAIR_RE = re.compile(r"<[|｜]ref[|｜]>[^<]*<[|｜]/ref[|｜]>\s*<[|｜]box[|｜]>[^<]*<[|｜]/box[|｜]>")
_LAYOUT_MARKUP_TOKEN_RE = re.compile(r"<[|｜]/?(?:ref|box)[|｜]?>|<[|｜]?/?(?:ref|box)[|｜]>")


def strip_layout_markup(text: str) -> str:
    """去掉版面识别输出的 <｜ref｜>类型<｜/ref｜><｜box｜>坐标<｜/box｜> 标注，只留可见文字。纯函数。"""
    return _LAYOUT_MARKUP_TOKEN_RE.sub("", _LAYOUT_MARKUP_PAIR_RE.sub("", text))


def _render_page_png(page_pdf_bytes: bytes, dpi: int = REMEDIATE_PNG_DPI) -> bytes:
    """单页 PDF 渲染为 PNG（缺省 200 DPI）。

    同步 CPU 操作、在事件循环线程上执行（PyMuPDF 非线程安全，本服务全部 PyMuPDF 调用同一口径，见
    recognize_pdf 内注）；单页一次约百毫秒级，且只在补救链末步触发。
    """
    doc = _open_pdf(page_pdf_bytes)
    try:
        if len(doc) == 0:
            raise ValueError("PDF 无页面，无法渲染")
        return doc[0].get_pixmap(dpi=dpi).tobytes("png")
    finally:
        doc.close()


def _parse_single_page(response: httpx.Response) -> tuple[Optional[tuple[str, Optional[str]]], str]:
    """从单页上传的 2xx 响应取 (页结果, 形状说明)。页结果 = (text, finish_reason)，响应畸形为 None——此时形状说明
    指出是哪里不对：只有类型名与键名，供日志使用，不带载荷内容（识别响应体可能就是页文本）。"""
    try:
        payload = response.json()
    except ValueError:
        return None, "not JSON"
    if not isinstance(payload, dict):
        return None, f"payload is {type(payload).__name__}"
    if "pages" not in payload:
        return None, "pages missing"
    entries = payload["pages"]
    if not isinstance(entries, list):
        return None, f"pages is {type(entries).__name__}"
    if not entries:
        return None, "pages is empty"
    if not isinstance(entries[0], dict):
        return None, f"pages[0] is {type(entries[0]).__name__}"
    text = entries[0].get("text")
    if not isinstance(text, (str, type(None))):
        return None, f"pages[0].text is {type(text).__name__}"  # 页文本不是字符串（数字/列表…）：与畸形响应同待
    return ("" if text is None else text, entries[0].get("finish_reason")), ""


def _retry_after_label(status: int, value: Optional[str]) -> str:
    """补救日志里 429 的 Retry-After 附注：纯数字 → 秒数，没给或不是纯数字 → '-'；非 429 为空串。"""
    if status != 429:
        return ""
    seconds = _retry_after_seconds(value)
    return ", Retry-After=-" if seconds is None else f", Retry-After={seconds:g}s"


class RescueBudget:
    """一次请求的补救时间预算：过了截止时刻，补救请求不再发（R-30）。

    接口那头一批最多等 900 秒，超时就把整批重发——重复计费。复读页一页最多要补发 7 次，端点慢的时候光补救就能把
    一批拖过这条线。预算从请求开始算；已经在飞的请求等它结束（不发新的、不掐旧的），没救回的页照旧落本机引擎。
    `skipped` 记下因此没发的请求数（只给汇总行用）。seconds 为 0 / None = 不限。
    """

    __slots__ = ("deadline", "skipped")

    def __init__(self, seconds: Optional[float] = None):
        self.deadline = time.monotonic() + seconds if seconds else None
        self.skipped = 0

    def exhausted(self) -> bool:
        return self.deadline is not None and time.monotonic() >= self.deadline

    def skip(self, page_no, step: str) -> None:
        """一步补救因为预算用完没有发。page_no 是文档页号；补发一轮是整批，记 batch。"""
        self.skipped += 1
        logger.debug("remediate page=%s: %s not sent (rescue budget exhausted)", page_no, step)


async def _remediate_resend(client: OnlineOcrClient, filename: str, data: bytes, content_type: str,
                            purpose: str, page_no: int, step: str, budget: Optional[RescueBudget] = None) -> Optional[str]:
    """补救链一步重发：限并发 3。任何不成（429/传输错/超时/非 2xx/响应畸形/非 stop/无可见文字）都只算
    本步失败、返回 None——不抛、不记降级（页级重试不是端点健康的独立证据）。成功返回可见文字。

    预算用完（RescueBudget）就不发：排在限流门里等到了位置也要再看一次——等的时候预算可能刚好用完。
    """
    if budget is not None and budget.exhausted():
        budget.skip(page_no, step)
        return None
    try:
        async with client._remediate_gate:
            if budget is not None and budget.exhausted():
                budget.skip(page_no, step)
                return None
            response = await client._post_ocr(purpose, filename, data, content_type)
    except (asyncio.TimeoutError, httpx.HTTPError) as exc:
        logger.debug("remediate page=%s: %s resend failed (%s: %s)", page_no, step, type(exc).__name__,
                    str(exc).rstrip() or "-")
        return None
    status = response.status_code
    if not 200 <= status < 300:
        # 只记状态码（429 另记 Retry-After 的秒数），不记响应体：鉴权失败时是服务商的错误体，可能带回显的密钥片段
        logger.debug("remediate page=%s: %s resend failed (HTTP %d%s)", page_no, step, status,
                    _retry_after_label(status, response.headers.get("Retry-After")))
        return None
    parsed, shape = _parse_single_page(response)
    if parsed is None:
        # 畸形 2xx 只记载荷形状：识别响应体可能就是页文本
        logger.debug("remediate page=%s: %s malformed response (%s)", page_no, step, shape)
        return None
    text, finish_reason = parsed
    if purpose == LAYOUT_PURPOSE:
        text = strip_layout_markup(text)
    # 实测版面端点会回 finish_reason=stop 却零字符：只看 finish_reason 不够
    if finish_reason != "stop" or not text.strip():
        logger.debug("remediate page=%s: %s unusable (finish_reason=%s, %d chars)", page_no, step, finish_reason, len(text))
        return None
    return text


async def remediate_length_page(client: OnlineOcrClient, page_pdf_bytes: bytes, page_no: int, *,
                                text: Optional[str] = None, orient=None, notes: Optional[dict] = None,
                                budget: Optional[RescueBudget] = None) -> Optional[dict]:
    """难页补救链——重发在前、删废字兜底（R-11）。难页 = 复读页（finish_reason=length），或在线回了空文本、
    本机却认出了字的页（R-28，这种页不带 text，不走删废字）。

    成功返回页条目 {page, text, finish_reason: "stop", remediation, incomplete}：remediation ∈ rich_layout /
    png / upright / strips / strips_red / trim 说明这一页是怎么救回来的，incomplete=True 只在删废字兜底时出现
    （文本可能只有半页）。全败返回 None，调用方把这一页落本机引擎——那之后本机怎么认，看 `notes`。
    `budget`（RescueBudget）用完后，后面每一步重发都不发。

    ① 版面识别单页重发（purpose=rich_layout_recognition，同一端点、同两字段）：输出带 <｜ref｜>/<｜box｜>
       标注，去掉后取可见文字。
    ② 200 DPI PNG 单页重发（purpose=text_recognition，image/png）：换一种输入形态，复读常随之消失。
       渲染不出 PNG 不提前返回——继续走 ④，删废字可能还有半页。
    ③ ② 渲染出了 PNG、重发却仍复读：转正整页、上下两条（region_rescue.rescue_by_regions）。横着扫的页判出转了
       多少度（`orient(image)` 异步、可选）就先把转正后的整页发一次；不成切上下两条同时发，仍复读的那条换红通道
       再发一次。只切一刀：行不会被切断。
    ④ 仅当 ③ 也不成、且调用方经 text 传入了端点原样返回的复读文本：trim_repeat_loop 在循环起点截断、
       留真实前缀，非空即作兜底（半页胜过空页），带 incomplete=True。实测复读循环点之前的文本中位只有
       345 字（≈半页），所以删废字不得排在重发前面——重发才拿得到整页。
    每步重发「成功」= 输出 finish_reason=stop 且去空白后非空。补救请求的 429/传输错只算本步失败，不记降级。
    page_no 只用于日志与结果条目。

    `notes`（可选，调用方给的字典）：③ 跑过之后写进两样，给本机多路识别用——
    rotation = 这一页顺时针转了多少度就正；partial = 在线正常结束、但另一条没认出来的那几条的可见文字。
    """
    stem = f"page-{page_no:04d}"
    recovered = await _remediate_resend(client, f"{stem}.pdf", page_pdf_bytes, "application/pdf",
                                        LAYOUT_PURPOSE, page_no, "rich_layout", budget)
    if recovered is not None:
        logger.debug("remediate page=%s: rich_layout resend ok (%d chars)", page_no, len(recovered))
        return _remediated(page_no, recovered, "rich_layout")
    try:
        png = _render_page_png(page_pdf_bytes)
    except Exception as exc:  # 渲染不出（零页/页面损坏等）：不停链，交给 ④ 兜底；不吞取消（CancelledError 非 Exception）
        logger.warning("remediate page=%s: PNG render failed (%s: %s), trying trimmed fallback",
                       page_no, type(exc).__name__, exc)
    else:
        recovered = await _remediate_resend(client, f"{stem}.png", png, "image/png", OCR_PURPOSE, page_no, "png", budget)
        if recovered is not None:
            logger.debug("remediate page=%s: png resend ok (%d chars)", page_no, len(recovered))
            return _remediated(page_no, recovered, "png")
        regions = await rescue_by_regions(
            lambda filename, data, step: _remediate_resend(client, filename, data, "image/png", OCR_PURPOSE,
                                                            page_no, step, budget),
            Image.open(io.BytesIO(png)), stem, page_no, orient=orient)
        if notes is not None:
            notes["rotation"] = regions["rotation"]
            notes["partial"] = regions["partial"]
        if regions["remediation"]:
            logger.debug("remediate page=%s: %s ok (%d chars, turned %d deg)", page_no, regions["remediation"],
                        len(regions["text"]), regions["rotation"])
            return _remediated(page_no, regions["text"], regions["remediation"])
    if text is not None:
        trimmed = trim_repeat_loop(text)
        if trimmed.strip():
            logger.debug("remediate page=%s: resends failed, trimmed fallback (%d -> %d chars, incomplete)",
                        page_no, len(text), len(trimmed))
            return _remediated(page_no, trimmed, "trim", incomplete=True)
    logger.debug("remediate page=%s: all steps failed, falling back to local", page_no)
    return None


def _remediated(page_no: int, text: str, remediation: str, incomplete: bool = False) -> dict:
    """补救成功的页条目：与 RecognizeResult.pages 同形的 page/text/finish_reason，外加救回方式与完整性标记。"""
    return {"page": page_no, "text": text, "finish_reason": "stop", "remediation": remediation, "incomplete": incomplete}
