# OCR 在线模式（DeepSeek 专用端点）实施计划：默认 12 并发 → 降级 8 → 回落本机

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 `services/ocr` 内新增在线识别模式——PDF 扫描页发往 DeepSeek 专用 OCR 端点 `/v1/tools/ocr`，按用户裁定执行「默认 12 并发 → 429/失败降级 8 并发 → 在线整体不可用回落本机引擎」，`/ocr` 契约与 API/ai-worker 镜像零改动。

**Architecture:** 在线逻辑全部在 OCR 服务进程内（`online_ocr.py` 新模块 + `main.py` 分支），API 侧 `OcrService` 只做三件配套：模式探测（`/health` 新增 `online` 字段）、批并行与批大小按模式分档、结果缓存键加引擎分桶。文字层快速路径不动；单页图片请求恒走本机引擎（本机单页冷启动 0.9s 快于在线 4.4s，且在线按页计费）。

**Tech Stack:** Python 3 / FastAPI / httpx（新增，`trust_env=False` 直连）/ PyMuPDF（子 PDF 分片，calib.py 同款）；NestJS 侧 jest + mock fetch。

**Spec:** 校准实测报告 `~/桌面/ocr-compare-2026-11-26/REPORT.md`（桌面工件，不入库；本计划已内嵌全部关键数字）。接入面评估依据：2026-11-26 会话结论（memory `deepseek-online-ocr-vs-local`）。

## 裁定记录（2026-11-30，用户裁定）

1. **默认 12 并发**：每份 ≤40MiB 且 ≤200 页，同时 12 份。实测 12×150 页=1,800 页 45.2s=**39.8 页/s**、12/12 全部 200、零 429（8 路对照 24.8 页/s，吞吐 1.6×仍近乎线性；账号上限 15）。
2. **降级 8 并发**：触发 429 后，本进程内降档至 8 并发（实测 8 路 24.8 页/s 亦无 429）。**恢复（2026-11-30 用户裁定）：5 分钟冷却，且等当前在飞的上传全部结束后，自动升回 12**——两个条件同时满足才升；从「回落本机」恢复时分两步（先回到 8 路试，稳了再回 12 路）。升档后窗口内又失败 = 退回并重新计时，连续失败则冷却时间翻倍（封顶 20 分钟）。默认值 `OCR_ONLINE_RECOVER_MS=300000`。
3. **回落本机引擎**：在线整体不可用（网络错误/API 错误/鉴权失败）→ 回落现有 `_ocr_pdf` 本机路径（RapidOCR），行为与现状一致。**细则（2026-11-30 随裁定 2 一并定）**：429 只降到 8 路、不回落本机（服务是好的，只是忙）；网络错/5xx/鉴权失败/超时一次降到 8 路，两次才回落本机（一次抖动不至于）；回落时**已识别的页保留、只补缺页**，不重做、不重复计费。
4. **范围口径**：仅 PDF 扫描页走在线；文字层页走现有快速路径；单页图片请求（专家证件录入、手写备忘等）恒本机（**2026-11-30 用户裁定**，见后续裁定第 7 条）。**知识库不走在线**（2026-11-30 用户裁定，见下方「后续裁定」第 6 条）：知识库后台解析恒用本机引擎，其余调用方（投标分析、审查文件、项目管理字段提取、标书导入）按开关走在线。

> **为什么份上限是 40MiB/200 页而不是 1000 页**（用户 11-30 问）：1000 页是页数上限，但实测单次体积上限仅 50MiB——11-26 实测 48.48MiB 通过、51.05MiB 被 413；11-30 复探 50.8/59.5/79.5/94.6MiB 四档全部 413、响应为 nginx 默认错误页（**网关闸，与 `client_max_body_size 50m` 吻合**），官方文档当日仍写 100MiB 与实测不符——真实扫描页 ~250KB/页，50MiB≈200 页，体积线先于页数线触发。40MiB 对 50MiB 实测留两成余量（页密度不均，150 页的份实测 28.6–41.2MiB 波动）。另有：单请求总时长 180s 上限（份越大越逼近超时）、复读页放大（每复读页整份多等 ~10s）、失败爆炸半径。且 200 页×12 并发=2400 页在飞，单本 956 页一轮即完；份放大会把并发拖回 1。

## 现状核对（对照实际代码审定，2026-11-30）

| 记忆/假设 | 核对结果 |
|---|---|
| `/ocr` 契约 = file/dpi/max_pages/page_range → {text, page_count, processed_pages, pages} | ✅ `services/ocr/main.py:123-146`。`pages` 条目带 `source: 'text-layer'|'ocr'`（main.py:331-354）；响应**无顶层引擎字段** |
| 引擎项只有 rapid/easy/opendataloader、无在线开关 | ✅ `ocr_engine.py:78` `OCR_ENGINE` 三值；main.py:142 仅对 `opendataloader` 特殊分支 |
| 文字层快速路径 | ✅ main.py:44 `OCR_TEXT_LAYER_MIN_CHARS=100` + U+FFFD 拒绝（main.py:50-62）+ 位图覆盖率护栏 main.py:47/65-74（在线分流须复用这两函数） |
| 单 uvicorn 进程 `--workers 1` | ✅ `start.sh` 末行 `--workers 1 --timeout-keep-alive 300` |
| 生产镜像 requirements-prod.txt 无 httpx | ✅ 清单仅 fastapi/uvicorn/multipart/rapidocr/Pillow/numpy/PyMuPDF/python-dotenv；Dockerfile:42-44 装 prod 清单 → **须加 httpx 重打镜像** |
| API 单出口 OcrService | ✅ 仅 `local-ai/ocr.service.ts` 发 `POST {OCR_SERVICE_URL}/ocr`；project-management/tender-review 经 `knowledge/services/document-parser.service.ts` 间接消费（14 处引用全走它） |
| API 仅按字节分批：≤20MB 整传、>20MB page_range 分批、批间串行 | ✅ ocr.service.ts:241-252（`OCR_LARGE_FILE_MB`=20）、批循环 `for...await` 串行 ocr.service.ts:324-352 |
| `OCR_BATCH_PAGES` 现 40、批间串行 | ✅ apps/api/.env:43；ocr.service.ts:71 默认 40 |
| 缓存键 `ocr:v1:*` TTL 7 天，切换引擎后旧结果仍命中 | ✅ ocr.service.ts:96-105 键=`ocr:v1:{scope}:{sha256[:40]}:{maxPages}:{pageRange}`、TTL 默认 604800s。**在线/本机结果同键互串是真实风险，须分桶（见 Task 4）** |
| dev :8110 进程继承 shell 代理变量 | ✅ dev 链 `scripts/services-up.sh:54` setsid 拉起 `services/ocr/start.sh`，继承 shell 环境 → 在线客户端必须 `trust_env=False` |
| 服务端 max_pages 默认 200 | ✅ main.py:42 `OCR_MAX_PAGES_DEFAULT=200`——API 批调 200 页与之一致 |
| 本机引擎 0.9s/页、单请求串行锁 | ✅ main.py:36 `_ocr_lock` 全局串行化本机 OCR；**在线网络等待不得持有该锁**（/health busy 会假报） |
| API 单批超时 5 分钟 | ✅ `OCR_BATCH_TIMEOUT_MS=300000`；在线 200 页批 ≈30s 在窗内；:3005 代理 120s 窗同理（本机口径批 40 页 ≈40s 也在窗内——**批大小按模式分档的理由**） |

**审计结论（决定设计的三处）**：
1. 12 并发要落地，API 的串行批循环必须并行化（在线模式），否则服务端每批只有 1 份在飞。
2. 本机口径批不能调大（40 页≈40s 串行安全；200 页≈180s 会穿代理窗/逼近超时）——批大小与并发数必须**按服务端模式分档**：API 探测 `/health` 的 `online` 字段（60s 缓存、探测失败=本机保守口径）。
3. 运行时降级在服务端发生，API 缓存键无法预知本批实际引擎 → 响应加顶层 `engine` 字段，缓存按引擎分桶。

## Global Constraints

- `/ocr` 请求/响应契约对既有调用方零破坏：只**新增**顶层 `engine` 字段，`pages`/`text`/`page_count`/`processed_pages` 语义不变。
- 所有 DeepSeek 调用直连 `trust_env=False`；端点恒为专用 OCR `/v1/tools/ocr`（不是对话模型——外发口径对外如此描述）。
- 分片铁律：每份 ≤40MiB 且 ≤200 页（`OCR_ONLINE_SHARD_MAX_MB=40`/`OCR_ONLINE_SHARD_MAX_PAGES=200`）。
- 在线网络等待期间不持 `_ocr_lock`；`/health` 在在线请求处理中必须 `busy=false`（本机回落页除外）。
- 复读页（`finish_reason=length`）不得直接进下游：删废字 → rich_layout 单页重发 → 另存 PNG 单页重发 → 仍失败本机引擎单页（实测 43 固定复读页救回 39，残留 0.4% 进本机）。
- 服务端从 `services/ocr/.env` 读 `DEEPSEEK_API_KEY`（独立于 apps/api/.env，两进程不同配置面）；dev 与生产 env 均为显式开关，缺省（未设）=纯本机、行为与现状完全一致。

## Review Focus

1. **缓存混桶**：在线模式下同一输入先在线后本机（或反之），命中另一引擎的旧结果 → Task 4 的引擎分桶测试（键=`ocr:v2:{scope}:{engine}:…`，读按 deepseek→local 双键探测）。
2. **降级后丢页**：429 降档或回落本机时，已识别页必须保留、未识别页必须补齐，`processed_pages` 不得虚报 → Task 2/3 的页完整性测试。
3. **在线挂起假占锁**：在线请求网络等待期 `/health` 必须 `busy=false`、`/ocr` 可并发到达 → Task 3 的并发/健康测试。
4. **复读页补救耗尽仍空**：任何补救链失败都不能产出空页文本冒充结果——落回本机单页仍空才允许空 → Task 2 测试。
5. **模式探测失败=保守**：API 探测 `/health` 失败/超时，必须按本机口径（批 40、并发 1），不得误开 12 并发撞代理窗 → Task 4 测试。

## File Structure

| 文件 | 职责 |
|---|---|
| `services/ocr/online_ocr.py`（新） | DeepSeek 专用端点客户端：分片（子 PDF）、并发上传（Semaphore）、单份响应解析（pages/finish_reason/usage）、复读补救编排、降级状态机（12→8→local + 冷却升档） |
| `services/ocr/test_online_ocr.py`（新） | httpx.MockTransport 单测：分片边界/并发档/429 降级/复读补救/回落判定 |
| `services/ocr/main.py`（改） | `/ocr` 在线分支（开关 + 页级分流复用 `_should_use_text_layer`/`_page_image_ratio`）；响应加 `engine`；`/health` 加 `online` 段；不持锁的在线编排 |
| `services/ocr/test_main.py`（改） | 在线分支/回落/engine 字段/health 上报单测（沿用现有 unittest+Mock 风格） |
| `services/ocr/.env.example`、`requirements.txt`、`requirements-prod.txt`（改） | 新 env 项文档；两条清单加 `httpx` |
| `apps/api/src/local-ai/ocr.service.ts`（改） | 模式探测缓存（只在缓存未命中后调用）、批并行（在线档 12 并发×200 页批；本机档 1 并发×40 页批）、缓存键 `ocr:v2` + engine 分桶、`ocrPdf` 第 4 参 `{ engine?: 'local' }` 强制本机（只读只写本机桶）、`probeReplicas` 透传在线段 |
| `apps/api/src/local-ai/ocr.service.spec.ts`（**改，已存在 25 条**）+ `ocr.service.probe.spec.ts`（改，1 条） | 追加：模式分档/并行度/缓存分桶/探测失败保守口径/`probeReplicas` 透传及容错/强制本机五条；既有断言按 Task 4 的「存量断言受影响清单」调整，**不得覆盖重建** |
| `apps/api/src/knowledge/services/document-parser.service.ts`（改）+ `document-parser-progress.spec.ts`（改） | `ParseOptions` 加 `engine?: 'local'`，三条 OCR 路径透传给 `ocrPdf` 第 4 参；spec 追加 1 个 describe |
| `apps/api/src/knowledge/queues/knowledge-parse.processor.ts`（改）+ `knowledge-parse.processor.spec.ts`（改） | 知识库后台解析恒传 `engine: 'local'`（裁定 6 的唯一落点） |
| `apps/api/src/system-config/health-aggregate.service.ts`（改）+ `health-aggregate.service.spec.ts`（改） | `HealthReport.components.ocr` 加 `online?`——取第一个探活成功且带该段的副本（2 条透传用例） |
| `apps/web/src/components/admin/health/health-api.ts`（改）+ `health-api.test.ts`（新） | 类型加 `online?`；纯函数 `ocrEngineSub` 说明当前由谁识别（`node:test`，6 条断言） |
| `apps/web/src/app/(main)/admin/health/page.tsx`（改） | 仅 `:129` 副行改调 `ocrEngineSub`；瓷片组件与其余四张不动 |

---

### Task 1: DeepSeek 在线客户端与分片（services/ocr/online_ocr.py）

**Files:**
- Create: `services/ocr/online_ocr.py`
- Test: `services/ocr/test_online_ocr.py`
- Modify: `services/ocr/requirements.txt`、`services/ocr/requirements-prod.txt`（各加一行 `httpx`）

**Interfaces:**
- Consumes: 无（首个任务）；`fitz`（PyMuPDF）已在 venv。
- Produces:
  - `class OnlineOcrClient` — 构造 `(api_key: str, base_url: str, concurrency: int, shard_max_mb: int, shard_max_pages: int)`；`httpx.AsyncClient(trust_env=False)` 必须为构造行为之一。
  - `async def recognize_pdf(content: bytes, page_offset: int = 0) -> list[dict]` — 输入子 PDF 字节，返回 `[{page, text, finish_reason}]`；内部按 `(shard_max_mb, shard_max_pages)` 把输入再切份（输入的段仍可能 >40MiB，防 API 直连整书）、Semaphore(concurrency) 并发上传、单份 `asyncio.wait_for(240s)`。
  - `def split_shards(doc_bytes: bytes, max_mb: int, max_pages: int) -> list[bytes]` — 纯函数：每份 ≤max_mb 且 ≤max_pages（`fitz.open + insert_pdf + tobytes`，calib.py `build_shard` 同款）。

- [ ] **Step 1: 写失败测试**（`test_online_ocr.py`，`unittest + httpx.MockTransport`，沿用 test_main.py 风格）

```python
class ShardSplitTest(unittest.TestCase):
    def test_split_respects_page_and_byte_caps(self):
        # 构造 300 页 PDF（每页 300KB 左右），max_mb=40, max_pages=200
        # assert: 份数 == 2；每份页数 ≤200 且字节 ≤40MiB；页序列无重无漏

class OnlineClientTest(unittest.TestCase):
    def test_client_is_direct_no_proxy(self):
        # 构造后 assert client._transport 为 httpx.AsyncHTTPTransport 且 trust_env is False

    def test_recognize_parses_pages_and_finish_reason(self):
        # MockTransport 返回两份（200 页份 + 100 页份）DeepSeek 风格 JSON：
        # {"page_count":N,"pages":[{"index":i,"text":"..","finish_reason":"stop"|"length"}]}
        # assert: 返回条数 300、page 序号连续、length 页被标出

    def test_upload_carries_purpose_and_auth(self):
        # 捕获请求：header 含 Authorization: Bearer sk-...；multipart 含 purpose=text_recognition 与 file
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd services/ocr && .venv/bin/python -m unittest test_online_ocr -v`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `online_ocr.py`**

分片与并发上传按 calib.py 的 `build_shard`/`TimedStream` 语义（无需网卡采样与 JSONL 落盘）；multipart 手工拼装（`purpose` 字段必填、`file` 字段带 `shard-{first:04d}-{last:04d}.pdf` 名）；响应解析含 `pages[].index` 回位、`finish_reason`、`usage`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd services/ocr && .venv/bin/python -m unittest test_online_ocr -v`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add services/ocr/online_ocr.py services/ocr/test_online_ocr.py services/ocr/requirements.txt services/ocr/requirements-prod.txt
git commit -m "feat(ocr): DeepSeek 专用端点在线客户端与分片（≤40MiB/200 页，httpx 直连）"
```

---

### Task 2: 降级状态机与复读补救编排

**Files:**
- Modify: `services/ocr/online_ocr.py`
- Test: `services/ocr/test_online_ocr.py`

**Interfaces:**
- Consumes: Task 1 的 `OnlineOcrClient`。
- Produces:
  - `class DegradeState` — **进程级单例**（`main.py` 持有一份，所有 `/ocr` 请求共用；在线路径不持 `_ocr_lock`、多个请求并发在飞，各持一份会让 A 请求降了档而 B 请求仍按 12 发）。
    - `level: 'full' | 'degraded' | 'local'`；`effective_concurrency()`（full→12、degraded→8、local→0）。
    - `record_failure(kind: 'rate_limit' | 'unavailable')`——**只降一档、幂等**：`full`→`degraded`→`local`，已 `local` 保持。同一批里连续 5 份 429 不得连降两档（否则一次 12 路的 429 风暴直接把在线打死、整批回落本机）。`kind` 决定降哪一档：`rate_limit`（HTTP 429）只 `full`→`degraded`，**不把 `degraded` 再降到 `local`**（429 说明服务是好的、只是忙；8 路下仍 429 就停发等待，见下）；`unavailable`（网络错、5xx、鉴权失败、超时）才降到 `local`。
    - 在飞计数：`inflight: int`，每份上传开始 +1、结束 −1（`asyncio` 单线程内无竞态，仍用 `try/finally` 保证异常路径也减）。
    - **升档条件（2026-11-30 用户裁定「5 分钟冷却（等当前任务结束）自动升回 12」）**——两个条件同时满足才升：
      1. 距最近一次 `record_failure` **且**最近一次升档尝试 ≥ `recover_ms`（默认 300000）；
      2. `inflight == 0`——当前在飞的上传全部结束。**「等当前任务结束」= 等进程内全部在飞上传清零**，不是等触发 429 的那一份：一份触发时同批其余 11 份仍在按 12 并发跑，只等那一份等于没等。
    - `try_recover(now) -> bool`：条件不满足返回 `False`、状态不变；满足则**升一档**（`local`→`degraded`、`degraded`→`full`）并记下本次升档尝试时刻。
    - **升档后 5 分钟内再失败 = 退回原档并重新计时**；连续 3 次升档失败的，把 `recover_ms` 翻倍（5→10→20 分钟，封顶 20 分钟）——在线端点长时间不稳时不要每 5 分钟去撞一次。
  - `async def remediate_length_page(client, page_pdf_bytes: bytes, page_no: int) -> dict | None` — 复读页补救链：删废字（文本中首次连续两次出现的 ≥64 字符片段为循环起点截断）→ `rich_layout_recognition` 单页重发 → 另存 PNG（200 DPI）单页重发 → 全败返回 None（由调用方落本机单页）。

- [ ] **Step 1: 写失败测试**

```python
class DegradeStateTest(unittest.TestCase):
    def test_full_to_degraded_to_local(self):
        # unavailable 连续两次 record_failure → level 依次 degraded、local；effective_concurrency 12→8→0

    def test_rate_limit_never_reaches_local(self):
        # 429 风暴：full 下连发 5 次 record_failure('rate_limit')
        # → level 恰为 degraded（只降一档、幂等），concurrency 8；绝不会是 local

    def test_unavailable_needs_two_failures_to_reach_local(self):
        # unavailable（网络错/5xx/鉴权失败/超时）表示在线此刻不可用，但一次抖动不至于回落本机：
        # full 下 record_failure('unavailable') → level degraded；
        # degraded 下再 unavailable → local（两次 unavailable 才回落本机）

    def test_recover_waits_for_cooldown_window(self):
        # degraded 后冻结 time.monotonic：inflight=0 但距失败 < recover_ms
        # → try_recover() 返回 False、level 仍 degraded

    def test_recover_waits_for_inflight_uploads_to_drain(self):
        # 「等当前任务结束」：距失败已超 recover_ms，但 inflight=3（同批其余份仍在飞）
        # → try_recover() False、level 仍 degraded；逐份结束 inflight 2→1→0 后 → True、level 回 full

    def test_recover_climbs_one_tier_at_a_time(self):
        # local 态冷却期满且 inflight=0 → 第一次 try_recover() 升到 degraded（不是直接回 12）；
        # 再过一个 recover_ms 且 inflight=0 → 第二次升到 full。
        # 裁定「自动升回 12」= 最终回到 12，但分两步：从「在线不可用」直接跳 12 路，
        # 等于拿 12 路去探一个刚挂掉的服务

    def test_failure_right_after_recovery_reverts_and_restarts_clock(self):
        # degraded 升回 full 后 1 分钟（< recover_ms）又 429 → level 退回 degraded、计时从这次失败重新起算

    def test_repeated_failed_recoveries_back_off(self):
        # 连续 3 次「升档后窗口内又失败」→ 生效的 recover_ms 变为 2×（10 分钟）；
        # 再 3 次 → 20 分钟封顶，不再翻倍
```

> `inflight` 的增减由 `OnlineOcrClient` 的每份上传负责（Task 1 的 `recognize_pdf` 在 `async with sem` 前后 `state.inflight += 1` / `finally` 里 `-= 1`）。Task 2 只定义 `DegradeState` 的字段与 `try_recover` 判定；Task 3 在**每次取并发额度之前**（`acquire` 信号量之后、发请求之前）调一次 `state.try_recover(time.monotonic())`——那是唯一能观察到「在飞清零 + 冷却期满」的时机，不需要另起定时器。

```python
class RemediateTest(unittest.TestCase):
    def test_repeat_segment_truncated(self):
        # 文本 = 真实前缀 + 循环段×3 → 输出=真实前缀（无循环）
    def test_rich_layout_then_png_fallback(self):
        # 第一次 rich_layout 请求返回 length → 断言第二次以 PNG 重发；返回 stop 非空 → 成功
    def test_exhausted_returns_none(self):
        # rich_layout 与 PNG 均 length/空 → None
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd services/ocr && .venv/bin/python -m unittest test_online_ocr -v`
Expected: FAIL（类不存在）

- [ ] **Step 3: 实现降级状态机与补救编排**

单页重发端点同 `/v1/tools/ocr`（`purpose` 换 `rich_layout_recognition`；PNG 单页以 `image/png` 上传）；补救请求也走 `trust_env=False` 客户端，限并发 3（不占主批 12 路预算的剩余额度——账号限 15）。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd services/ocr && .venv/bin/python -m unittest test_online_ocr -v`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add services/ocr/online_ocr.py services/ocr/test_online_ocr.py
git commit -m "feat(ocr): 在线降级状态机（12→8→本机+冷却升档）与复读页补救链"
```

---

### Task 3: /ocr 在线分支与回落（main.py 集成）

**Files:**
- Modify: `services/ocr/main.py`
- Test: `services/ocr/test_main.py`

**Interfaces:**
- Consumes: Task 1 `OnlineOcrClient`、Task 2 `DegradeState`/`remediate_length_page`；现有 `_should_use_text_layer`/`_page_image_ratio`/`_run_ocr_batch`/`_run_ocr_single`/`_ocr_pdf`。
- Produces: 服务端 env（`services/ocr/.env`）：
  - `OCR_ONLINE_ENABLED=1`（缺省 0=纯本机）、`OCR_ONLINE_CONCURRENCY=12`、`OCR_ONLINE_CONCURRENCY_DEGRADED=8`、`OCR_ONLINE_SHARD_MAX_MB=40`、`OCR_ONLINE_SHARD_MAX_PAGES=200`、`OCR_ONLINE_RECOVER_MS=300000`、`DEEPSEEK_API_KEY`、`DEEPSEEK_OCR_URL=https://api.deepseek.com/v1/tools/ocr`。
  - `/ocr` 新增表单参数 `engine`（可选，缺省 `"auto"`）：`"auto"`=按开关与当前档位决定；`"local"`=调用方强制本机（在线开关开着也不联系在线服务，不计入降级状态机）；其它值 400。
  - `/health` 响应新增 `online: {enabled, level, concurrency}`（`level` ∈ `'full'|'degraded'|'local'`；`concurrency` = **当前档位生效并发**：full→12、degraded→8、local→0；`enabled=False` 时 `level='full'`、`concurrency=12` 仅表示配置值，前端只看 `enabled`）。健康页卡片的在线状态行以此为唯一数据源（后续裁定 5）。

- [ ] **Step 1: 写失败测试**（`test_main.py` 追加，沿用 unittest+Mock/patch 风格）

```python
class OnlineBranchTest(unittest.TestCase):
    def test_off_by_default_pure_local(self):
        # patch os.environ 无 OCR_ONLINE_ENABLED；patch main._ocr_pdf 记录调用
        # 构造 2 页无文字层 PDF 走 /ocr 处理器 → 断言走 _ocr_pdf、响应顶层 engine=='local'
        # （engine 字段恒存在：'deepseek'|'local'，开关关闭时为 'local'）

    def test_online_pages_get_engine_field(self):
        # OCR_ONLINE_ENABLED=1 + patch OnlineOcrClient.recognize_pdf 返回两页
        # 断言响应 pages 结构不变、顶层 engine=='deepseek'、文字层页仍 source='text-layer'

    def test_online_failure_falls_back_local(self):
        # recognize_pdf 抛错 → 断言回落 _ocr_pdf 本机路径、engine=='local'、processed_pages 完整

    def test_429_degrades_to_8_without_abandoning_the_batch(self):
        # 裁定 2：429 只是「忙」，不是「不可用」。
        # 开关开、12 份在飞，其中 1 份回 429 → 断言：
        #   ① 那一份按 Retry-After 重试（无 Retry-After 则 1s/2s/4s，至多 3 次）后成功；
        #   ② DegradeState.level == 'degraded'（effective 8），**不是** local；
        #   ③ 响应 engine=='deepseek'、processed_pages 完整——其余 11 份的结果全部保留；
        #   ④ 同批若再有 4 份也 429，level 仍是 degraded（record_failure 幂等，不连降）

    def test_second_unavailable_failure_falls_back_and_keeps_finished_pages(self):
        # 两次 unavailable 才回落本机。构造：degraded 态下某份上传抛网络错 → level 到 local。
        # 断言：已识别成功的页**原样保留**（不重做、不重复计费），只有缺失的页走 _ocr_pdf 本机；
        #       响应 engine=='local'（本批有页由本机产出即报 local——如实反映，不冒充全在线）；
        #       processed_pages 完整、页序正确、无重复页号

    def test_local_tier_requests_use_local_engine_without_calling_online(self):
        # level 已是 local 时来一个新请求 → 断言直接走 _ocr_pdf、在线客户端零调用、
        #       不等待（不因为想升档而让请求挂 5 分钟）、响应 engine=='local'

    def test_recovery_is_attempted_before_taking_a_slot(self):
        # 「5 分钟冷却（等当前任务结束）自动升回 12」：
        # local 态、冷却已满、inflight==0 → 新请求在取并发额度前调 try_recover → 升到 degraded，
        #       本请求按 8 并发走在线（响应 engine=='deepseek'）；
        # 对照：inflight>0（另一请求的上传仍在飞）时同一请求**不升档**、仍走本机

    def test_health_reports_online_segment(self):
        # OCR_ONLINE_ENABLED=1 → payload['online'] == {enabled: True, level: 'full', concurrency: 12}
        # 缺省 → enabled False

    def test_health_reflects_degraded_and_local_levels(self):
        # 健康卡片状态行的唯一数据源（后续裁定 5）：
        # DegradeState 降到 degraded → online == {enabled: True, level: 'degraded', concurrency: 8}
        # 再降到 local → online == {enabled: True, level: 'local', concurrency: 0}
        # （enabled 仍为 True：开关是开的，只是在线此刻不可用）

    def test_online_never_holds_ocr_lock(self):
        # patch _run_ocr_batch 抛 AssertionError 若被调用；在线识别进行中（异步未决）
        # 断言 /health busy == False

    def test_request_engine_local_bypasses_online_even_when_enabled(self):
        # 后续裁定 6（知识库不走在线）的服务端一半：
        # OCR_ONLINE_ENABLED=1；patch OnlineOcrClient.recognize_pdf 为「一被调用就 AssertionError」
        # /ocr 带 engine='local'（2 页无文字层 PDF）→ 断言走 _ocr_pdf 本机路径、engine=='local'、
        # 在线客户端零调用、DegradeState 档位不变（强制本机不算在线失败、不得触发降档）
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd services/ocr && .venv/bin/python -m unittest test_main -v`
Expected: FAIL（新用例红）

- [ ] **Step 3: 实现 main.py 在线分支**

`/ocr` 新增表单参数 `engine: str = Form("auto")`——取值 `"auto"`（缺省，按开关与档位决定）或 `"local"`（调用方强制本机，**在线开关开着也不联系在线服务**）；其它值 → 400 `Invalid engine`。`"local"` 直接进现有 `_ocr_pdf`，不经过在线客户端、不计入降级状态机（后续裁定 6：知识库后台解析恒用本机）。

PDF 的 `auto` 路径改为：
1. **进在线前**：开关关 → `_ocr_pdf`；否则调一次 `state.try_recover(time.monotonic())`（升档的唯一触发点，见 Task 2）。升完仍 `local` → `_ocr_pdf`（**不等冷却**——不为升档让请求挂 5 分钟）。
2. 页级分流（现有逻辑提炼复用）→ 文字层页走快路径。
3. 待识别页打包子 PDF 交在线客户端（**全程不持 `_ocr_lock`**）。在线客户端内每份上传：`state.try_recover()` → 取并发额度（信号量上限 = `state.effective_concurrency()` 的**当前值**，降档后新取额度的份按 8 路排、在飞的不打断）→ 发请求。
4. **失败分级**（裁定 2，与 Task 2 的 `record_failure(kind)` 对应）：
   - HTTP 429 → 该份按 `Retry-After` 重试（无则 1s/2s/4s，至多 3 次），并 `record_failure('rate_limit')`（只降到 8，不打死在线）。重试耗尽仍 429 → 该份记为「未识别」。
   - 网络错/5xx/鉴权失败/超时 → `record_failure('unavailable')`，该份记为「未识别」。
5. **只补缺页**：对「未识别」的页号，`state.level` 仍为 `full`/`degraded` 时再发一轮在线（至多一轮）；仍未识别或已到 `local` → **仅这些页**走本机（渲染成图后交 `_run_ocr_batch`，页号保持原编号）。已成功的页不重做。
6. 复读页补救（Task 2，补救耗尽落 `_run_ocr_single` 本机单页）。

响应顶层 `engine`：全部待识别页由在线产出 → `'deepseek'`；**有任何一页落到本机** → `'local'`（如实反映——API 据此把结果放进本机缓存桶，见 Task 4；报 `deepseek` 会让一份混有本机输出的结果被后续在线调用当纯在线结果命中）。图片请求（`_ocr_image`）不动。开关关闭或 `engine="local"` 时行为与现状一致（`/ocr` 仅多一个顶层 `engine` 字段）。

- [ ] **Step 4: 跑测试确认通过 + 存量测试不回归**

Run: `cd services/ocr && .venv/bin/python -m unittest discover -v`
Expected: 全 PASS（test_main/test_ocr 诊断/test_config/test_online_ocr）

- [ ] **Step 5: 提交**

```bash
git add services/ocr/main.py services/ocr/test_main.py
git commit -m "feat(ocr): /ocr 在线分支（env 开关、engine 字段、health 上报、不持锁、回落本机）"
```

---

### Task 4: API 侧模式分档、批并行、缓存引擎分桶与知识库强制本机

**Files:**
- Modify: `apps/api/src/local-ai/ocr.service.ts`
- Modify: `apps/api/src/system-config/health-aggregate.service.ts`（`HealthReport.components.ocr` 加 `online?`）
- Modify: `apps/api/src/local-ai/ocr.service.spec.ts`（**已存在，459 行 25 条用例——是追加新 describe 并按下方注记调整既有断言，不是新建、不得覆盖**）
- Modify: `apps/api/src/local-ai/ocr.service.probe.spec.ts`（已存在，21 行；`probeReplicas` 返回类型变化后同步）
- Modify: `apps/api/src/system-config/health-aggregate.service.spec.ts`（追加 2 条透传用例）
- Modify: `apps/api/src/knowledge/services/document-parser.service.ts`（`ParseOptions` 加 `engine?`，三条 OCR 路径透传第 4 参）
- Modify: `apps/api/src/knowledge/services/document-parser-progress.spec.ts`（追加 1 个 describe；2 条既有断言按注记补 `undefined`）
- Modify: `apps/api/src/knowledge/queues/knowledge-parse.processor.ts:100`（`{ strictOcr: true }` → `{ strictOcr: true, engine: 'local' }`）
- Modify: `apps/api/src/knowledge/queues/knowledge-parse.processor.spec.ts:67`（既有断言的期望值同步）

**Interfaces:**
- Consumes: `/health` 的 `online` 段与 `/ocr` 的 `engine` 表单参数（Task 3）；现有 `cacheKey`/`ocrOnce`/`inflight`。
- Produces: 消费端 env（apps/api/.env 注释）：`OCR_BATCH_PAGES` 语义改为「**本机档**批页数」（保持 40）；新增 `OCR_ONLINE_BATCH_PAGES=200`、`OCR_ONLINE_BATCH_CONCURRENCY=12`；`OCR_MODE_PROBE_TTL_MS=60000`。
- Produces（供调用方使用）:
  - `OcrService.ocrPdf(buffer, maxPages = OCR_UNLIMITED_PAGES, onProgress?, options?: { engine?: 'local' })`——第 4 参可选，`engine: 'local'` = 强制本机（后续裁定 6）。不传 = 按开关。
  - `ParseOptions`（`knowledge/services/document-parser.service.ts`）加 `engine?: 'local'`，`parsePdf` 把它原样传给 `ocrPdf`。

- [ ] **Step 1: 写失败测试**（`ocr.service.spec.ts`）

```typescript
describe('ocr mode-aware batching', () => {
  it('online mode uses 200-page batches with 12-way parallel fetch', async () => {
    // mock health 探测返回 {online:{enabled:true,level:'full',concurrency:12}}
    // mock 内部 ocrPdfSingle 计数：断言 600 页 → 3 批、峰值并发 3、批大小 200
  });
  it('local mode keeps 40-page serial batches', async () => {
    // health 探测 {online:{enabled:false}} → 120 页 → 3 批串行（无并行窗口）、批大小 40
  });
  it('probe failure falls back to conservative local knobs', async () => {
    // health fetch 抛错 → 批 40、并发 1
  });
  it('cache key buckets by engine and probes deepseek first', async () => {
    // 响应 engine='deepseek' → set 键含 ocr:v2:pdf:deepseek:...；读时先 GET deepseek 桶再 local 桶
  });
  it('mode probe cached for 60s', async () => {
    // 两次调用间 health fetch 仅一次
  });
  it('probeReplicas carries the online segment from health body', async () => {
    // mock health 返回 {online:{enabled:true,level:'degraded',concurrency:8}}
    // → probeReplicas()[0].online 深等于该段
  });
  it('probeReplicas tolerates malformed health body', async () => {
    // 三个副本分别回：非 JSON 文本 / 缺 online 字段的 JSON / HTTP 500
    // → 不抛错；三者的 online 均为 undefined，ok 与 latencyMs 照常
  });
});

describe('ocr forced-local (knowledge base never goes online)', () => {
  // 后续裁定 6 的消费端一半
  it('sends engine=local to the service and skips the mode probe', async () => {
    // 服务端 health 报在线开启；ocrPdf(buffer, unlimited, undefined, { engine: 'local' })
    // → 请求体含 engine=local；health 探测 fetch 零调用（强制本机不需要知道服务端模式）
  });
  it('uses local batching knobs regardless of the probed mode', async () => {
    // 同上 + 120 页 → 3 批、批大小 40、串行（不得按在线档切成 200 页并行）
  });
  it('never reads the deepseek cache bucket', async () => {
    // Redis 里同一文件已有 ocr:v2:pdf:deepseek:* 的在线结果；
    // 强制本机调用 → 不得返回它（不得命中在线桶），须真发请求；结果写 ocr:v2:pdf:local:*
  });
  it('does not join an in-flight online request for the same file', async () => {
    // 同一文件正有一个「按开关」的在线识别在飞（inflight 表里有键）；
    // 此时发起强制本机调用 → 不复用那条 promise，另起一条本机请求
  });
  it('unforced callers still get the cached online result', async () => {
    // 对照：不带 engine 的调用照旧先命中在线桶（裁定 6 只约束显式强制本机的调用方）
  });
});

describe('ocrImage always uses the local engine (single images never go online)', () => {
  // 2026-11-30 用户裁定：证件录入、手写备忘等单页图片默认不走在线（本机单页 0.9s 快于在线 4.4s，且免费）
  it('never probes the server mode and never sends an engine field', async () => {
    // 服务端 health 报在线开启；ocrImage(buf, 'image/png', 'a.png')
    // → health 探测 fetch 零调用；/ocr 请求体的表单字段里没有 engine
  });
  it('accepts no engine option in its signature', async () => {
    // 类型层断言：Parameters<OcrService['ocrImage']> 的长度恒为 3（buffer/mimeType/filename）——
    // 有人给 ocrImage 加第 4 参 engine 时，此处的类型测试会在编译期报错（ts-jest 开着诊断）
  });
  it('caches in the local bucket only', async () => {
    // 同一张图识别两次 → 第二次命中 ocr:v2:img:local:*；
    // 即使 Redis 里预置了同内容 ocr:v2:img:deepseek:* 的键也不读（键里根本不存在 deepseek 桶的读路径）
  });
});

// document-parser：只有知识库那一处传 engine: 'local'
// 文件：apps/api/src/knowledge/services/document-parser-progress.spec.ts（改，追加一个 describe——
//       沿用该文件现有 mkParser 桩写法：ocr = { isAvailable, ocrPdf, ocrImage }，jest.mock('pdf-parse') 返回稀疏文本）
describe('DocumentParserService engine 转发（知识库不走在线）', () => {
  it('forwards engine local to ocrPdf on the scanned-PDF path', async () => {
    // parse(buf, 'application/pdf', 'scan.pdf', undefined, { strictOcr: true, engine: 'local' })
    // → ocrPdf 第 4 参深等于 { engine: 'local' }
  });
  it('forwards engine local on the garbled-text recovery path too', async () => {
    // 该 describe 内把 pdf-parse 桩改成「够长但含 U+FFFD」→ OCR 恢复路径（document-parser.service.ts:148）
    // 同样断言 ocrPdf 第 4 参深等于 { engine: 'local' }
  });
  it('passes no engine option when the caller does not ask for local', async () => {
    // parse(buf, 'application/pdf', 'scan.pdf') 与 parse(..., { strictOcr: true })
    // → ocrPdf 第 4 参为 undefined（审查文件上传、项目管理字段提取走这条：按开关，不受裁定 6 影响）
  });
});

// knowledge-parse.processor：知识库后台解析恒传 engine: 'local'
// 文件：apps/api/src/knowledge/queues/knowledge-parse.processor.spec.ts（改）
describe('KnowledgeParseProcessor 强制本机引擎', () => {
  it('PARSING → READY 路径调用 parser 时第 5 参为 { strictOcr: true, engine: "local" }', async () => {
    // h.parse 第 5 参深等于 { strictOcr: true, engine: 'local' }
  });
});
```

> **存量断言受影响清单——干跑实测，不是推测**（2026-11-30；基线 = 现有 `ocr.service.spec.ts` 25 条 + `ocr.service.probe.spec.ts` 1 条，共 26 条全绿；干跑在 `/tmp` 隔离副本上做，行号均指**当前真实文件**，工作区源码零改动）：
>
> **A. `local-ai/ocr.service.spec.ts`——实现顺序决定红多少**：
> - 探测若放在 `ocrPdf` 入口（查缓存之前）：**红 13 条**。其中 3 条护的是 2026-11-10 真实修复（「整文件缓存命中零 fetch 时仍补报进度」×2、「串行场景二次调用零 fetch」）——**这 3 条不得改**，必须靠「探测放在 compute 内部」让它们保持绿。
> - 探测放在 compute 内部（Step 3 的规定做法）：13 → 10 条。剩余 10 条全部因为**测试桩按下标/总数取请求**，`/health` 插到 `records[0]`、总数多 1：
>   - mock `mockRecordingFetch`（定义 `:133`，`records.push` 在 `:136`）不区分 URL，把 `GET /health` 当成 OCR 请求记进 `records`。**改法：mock 里对 `String(url).endsWith('/health')` 的请求单独回应 `{ ok: true, text: async () => '{}', json: async () => ({}) }` 且不 `records.push`**（一处改动，消 7 条）。
>   - 「并发场景」用例（`:364` 起）**不用** `mockRecordingFetch`，自带一个内联 fetch 桩（`:369-372`，同样 `records.push`）。干跑未改它也通过——该用例断言的是总数（见下条）与 `maxInFlight`，`/health` 入 records 不影响；**不必改**。若实现后此条红，按同样办法在该桩里排除 `/health`。
>   - 3 处断言数的是 `fetch.mock.calls` **总数**：`:281` 期望 1（相同参数二次调用命中缓存）、`:295` 期望 2（maxPages 不同两次 fetch）、`:393` 期望 4（并发场景）。各多 1 次 `/health`。**改法：加一个 `ocrCalls()` 辅助（`(global as any).fetch.mock.calls.filter((c: any[]) => !String(c[0]).endsWith('/health')).length`），三处改用它**。三条语义不变——「首次 N 次 `/ocr` + 1 次探测；二次调用缓存命中、**不重复探测**」正是要的行为。
>   - 两处改完：**26 条全绿**，25 条里**没有任何一条的期望值被放宽**（只是把 `/health` 从计数中排除）。
> - 同类断言里**不受影响、勿动**的三处：`:332`（探测重试期望 3——重试走 `probeWithRetry`→`ocrPdfSingle`，不经 `ocrPdfUncached`，没有 `/health`）、`:358/:361`（前后两次读总数再比较，多出的一次两边抵消）、`:418`（`records.filter(r => r.form.page_range)`，`/health` 不入 records 后自然排除）。
>
> **B. `knowledge/queues/knowledge-parse.processor.spec.ts:67`**——`toHaveBeenCalledWith(…, { strictOcr: true })` 精确匹配 `parser.parse` 第 5 参；知识库改为恒带 `engine: 'local'` 后，**把期望值改为 `{ strictOcr: true, engine: 'local' }`**（即上面那条新用例，二者合一，不另加重复用例）。
>
> **C. `knowledge/services/document-parser-progress.spec.ts:29` 与 `:36`**——`toHaveBeenCalledWith(Buffer, OCR_UNLIMITED_PAGES, cb)` 精确匹配 `ocrPdf` 的全部实参；`parsePdf` 透传第 4 参后多出一个值为 `undefined` 的实参，jest 判不等。**两条期望值末尾补 `undefined`**，行尾注释「第 4 参=engine 选项，未要求本机时为 undefined」。（`:116` `toHaveBeenCalledTimes(1)` 不受影响。）
>
> **D. 不受影响的（已验证，勿动）**：`ocrPdf` 只加第 4 参、不改行为时，`ocr.service` 的 26 条**全绿**（干跑变更 A）。
>
> **通过标准（Step 4）**：新用例全绿 + 上述 A/B/C 按本清单调整后全绿 + 26 条存量用例除「排除 `/health`」外**期望值零改动**。

- [ ] **Step 2: 跑测试确认失败**

先记基线（**spec 文件已存在，不是新建**——以下 4 个 spec 的现有用例此刻必须全绿，否则先查工作区是否带了别人的半成品）：

Run: `cd apps/api && npx jest src/local-ai/ocr.service.spec.ts src/local-ai/ocr.service.probe.spec.ts src/knowledge/services/document-parser-progress.spec.ts src/knowledge/queues/knowledge-parse.processor.spec.ts --coverage=false`
Expected: PASS，**共 48 条**（`ocr.service` 25 + `probe` 1 + `document-parser-progress` 10 + `knowledge-parse.processor` 12；2026-11-30 在未改动的工作区实测）——数字对不上说明工作区带了别的改动，先停下核对

再跑新用例确认红：
Run: `cd apps/api && npx jest src/local-ai/ocr.service.spec.ts src/local-ai/ocr.service.probe.spec.ts src/knowledge/services/document-parser-progress.spec.ts src/knowledge/queues/knowledge-parse.processor.spec.ts --coverage=false`
Expected: FAIL——新 describe 的用例红（`getOcrMode`/`engine` 选项/`online` 透传不存在），**既有用例此时仍应全绿**（尚未改实现）。注意 apps/api 的 ts-jest 开着类型诊断：新用例引用了不存在的属性会让**整套件**报「Test suite failed to run」而非逐条红——这是预期的，见 memory `jest-red-compile-failure-transpile-only`。

- [ ] **Step 3: 实现 ocr.service.ts 配套**

- `ocrPdfBatched` 改并发循环：批大小与并发按探测模式取（在线档 `OCR_ONLINE_BATCH_PAGES=200`×`OCR_ONLINE_BATCH_CONCURRENCY=12`；本机档 40×1）。实现用小并发池（`Promise` 池 + `allPages` 按 `startPage` 归位，`onProgress` 按完成数报）。
- 模式探测：`getOcrMode(): Promise<'online'|'local'>`——读 `/health` 的 `online.enabled`，60s 内存缓存，任何异常→`'local'`。
- **探测的调用位置（干跑实测得出，照此实现）**：`getOcrMode()` 只在 **`ocrOnce` 的 compute 闭包内部**调用（即 `ocrPdfUncached` / `ocrPdfBatched` 开头、`getPdfPageCount` 之前），**不得在 `ocrPdf` 入口或 `ocrOnce` 之前调用**。理由：缓存命中与 in-flight 合并路径不需要发任何请求，自然不需要知道服务端模式。干跑对照——探测放在 `ocrPdf` 入口：现有 26 条用例**红 13 条**（含护 2026-11-10 修复的「缓存命中零 fetch 仍补报进度」）；放在 compute 内部：这三条恢复绿。
- **强制本机（后续裁定 6 的消费端一半）**：`options.engine === 'local'` 时——① 不调用 `getOcrMode()`（不需要知道服务端模式，省一次 `/health`）；② 批大小与并发恒用本机档（40 页、串行），不看探测结果；③ 每个发往 `/ocr` 的请求体带 `engine=local`；④ **缓存只读、只写本机桶**（见下条），且 in-flight 键与「按开关」的请求**分开**（强制本机的调用不得复用同文件在飞的在线识别，反之亦然——in-flight 键里带上 engine 意向）。
- 缓存键：scope 前缀 `ocr:v1`→`ocr:v2`，加 engine 段（`ocr:v2:{scope}:{engine}:{hash}:{maxPages}:{pageRange}`）。写：按响应的 `engine` 字段落对应桶。读——**按调用方意向分两种**：`auto`（不传 engine）先查 deepseek 桶、未命中再查 local 桶；`engine:'local'` **只查 local 桶、不碰 deepseek 桶**（否则知识库强制本机的请求会命中别的调用方缓存的在线结果——带 Markdown/HTML 标记——裁定 6 在缓存层被绕过）。**`ocrImage` 恒本机、不参与任何在线逻辑**（2026-11-30 用户裁定：单页图片默认不走在线）——签名保持 3 参 `(buffer, mimeType, filename)`、**不加 `engine` 参数**、不调用 `getOcrMode()`、请求体不带 `engine` 字段、缓存键固定为 `ocr:v2:img:local:{sha256[:40]}:{0}:{all}`（与 PDF 同一个 `cacheKey(scope, buffer, maxPages=0, pageRange=null)` 函数、同一套格式，engine 段写死 `local`；`cacheKey` 需要能接收 engine 参数——PDF 路径传实际/意向引擎，图片路径传字面量 `'local'`）。
  - 响应缺 `engine` 字段（旧版 OCR 服务）→ 按 `'local'` 落桶。
- **健康卡片状态行的透传**（后续裁定 5，不新增界面）：
  - `probeReplicas()` 返回类型改为 `Array<{ url; ok; latencyMs; online?: { enabled: boolean; level: 'full'|'degraded'|'local'; concurrency: number } }>`——`res.json()` 解析 health 响应体取 `online` 段（解析失败/字段缺失/非 ok 副本 → `online` 省略，**不抛错**：健康聚合不能因为一个副本的 health 体不合预期而整体失败）。
  - `health-aggregate.service.ts` 的 `HealthReport['components']['ocr']` 加 `online?: 同上`——取**第一个 `ok` 且带 `online` 的副本**（与卡片探活取 `find((r) => r.ok)` 同一副本，保证状态行与延迟徽标说同一个副本）。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd apps/api && npx jest src/local-ai src/system-config/health-aggregate.service.spec.ts src/knowledge/services/document-parser-progress.spec.ts src/knowledge/queues/knowledge-parse.processor.spec.ts --coverage=false`
Expected: PASS——新用例全绿；既有用例除「存量断言受影响清单」A/B/C 列明的调整外**期望值零改动**（对照 Step 2 记下的基线数字）

- [ ] **Step 5: 提交**

```bash
git add apps/api/src/local-ai/ocr.service.ts apps/api/src/local-ai/ocr.service.spec.ts apps/api/src/local-ai/ocr.service.probe.spec.ts \
  apps/api/src/system-config/health-aggregate.service.ts apps/api/src/system-config/health-aggregate.service.spec.ts \
  apps/api/src/knowledge/services/document-parser.service.ts apps/api/src/knowledge/services/document-parser-progress.spec.ts \
  apps/api/src/knowledge/queues/knowledge-parse.processor.ts apps/api/src/knowledge/queues/knowledge-parse.processor.spec.ts
git commit -m "feat(ocr): 消费端按服务端模式分档（在线 12 并发×200 页批/本机 40 页串行）+ 缓存引擎分桶 ocr:v2 + health 透传在线档位 + 知识库恒走本机"
```

---

### Task 5: 健康页「OCR 识别服务」卡片副行——当前由谁识别

**Files:**
- Modify: `apps/web/src/components/admin/health/health-api.ts`（类型加 `online?`；新增纯函数 `ocrEngineSub`）
- Modify: `apps/web/src/app/(main)/admin/health/page.tsx:129`（副行改调 `ocrEngineSub`）
- Test: `apps/web/src/components/admin/health/health-api.test.ts`（新，`node:test`，沿用 `apps/web/src/lib/*.test.ts` 惯例；CI 的 `pnpm --filter web test` 已覆盖）

**Interfaces:**
- Consumes: Task 4 透传到 `HealthReport.components.ocr.online` 的段。
- Produces:
  - `health-api.ts` 的 `components.ocr` 类型加 `online?: { enabled: boolean; level: 'full' | 'degraded' | 'local'; concurrency: number }`。
  - `export const ocrEngineSub = (ocr: HealthReport['components']['ocr']): string | undefined`——回答「扫描件现在由谁识别」；返回值逐条见测试。写法沿用同文件 `fmtBytes`/`fmtAgo` 的 `export const … = (…): string =>` 风格。

- [ ] **Step 1: 写失败测试**（`health-api.test.ts`）

```typescript
import test from "node:test";
import assert from "node:assert/strict";
import { ocrEngineSub } from "./health-api";

const up = { ok: true, upCount: 1, total: 1, replicas: [] };

test("ocr engine sub says local when online is off or absent", () => {
  // 现状（开关缺省关闭）与旧版 OCR 服务的 health（没有 online 段）都落到这一句
  assert.equal(ocrEngineSub({ ...up }), "本机识别");
  assert.equal(ocrEngineSub({ ...up, online: { enabled: false, level: "full", concurrency: 12 } }), "本机识别");
});

test("ocr engine sub names the concurrency at the full tier", () => {
  assert.equal(ocrEngineSub({ ...up, online: { enabled: true, level: "full", concurrency: 12 } }), "在线识别 · 12 路并发");
});

test("ocr engine sub says the tier dropped, in plain words", () => {
  assert.equal(ocrEngineSub({ ...up, online: { enabled: true, level: "degraded", concurrency: 8 } }), "在线识别 · 已降至 8 路并发");
});

test("ocr engine sub says work moved to the local engine", () => {
  assert.equal(ocrEngineSub({ ...up, online: { enabled: true, level: "local", concurrency: 0 } }), "在线识别暂不可用，已转本机识别");
});

test("ocr engine sub says nothing when the service cannot be reached", () => {
  // 服务探不到：不对够不到的服务声称任何档位；返回 undefined 后 ProbeTile 落默认的「不可用」
  assert.equal(ocrEngineSub({ ok: false, upCount: 0, total: 2, replicas: [] }), undefined);
  assert.equal(ocrEngineSub({ ok: false, upCount: 0, total: 2, replicas: [], online: { enabled: true, level: "full", concurrency: 12 } }), undefined);
});

test("ocr engine sub does not invent a number for a level it does not know", () => {
  // 新前端对旧服务混部、或日后新增档位：只说在线，不拼不认识的并发数
  assert.equal(ocrEngineSub({ ...up, online: { enabled: true, level: "mystery" as never, concurrency: 12 } }), "在线识别");
});
```

> `ocrEngineSub` 直接放 `health-api.ts` 即可，不必另开文件：已实测 `tsx --test` 能解析 `@/` 别名、可 import 该文件（2026-11-30 探针验证）；`components/` 下已有 7 个 `.test.ts`，`src/**/*.test.ts` 的 glob 扫得到。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd apps/web && pnpm test`
Expected: FAIL（`ocrEngineSub` 未导出）

- [ ] **Step 3: 实现 `ocrEngineSub` 并接到卡片**

`page.tsx:129` 的 `sub={data ? \`副本 ${data.components.ocr.upCount}/${data.components.ocr.total} 可用\` : undefined}` 改为 `sub={data ? ocrEngineSub(data.components.ocr) : undefined}`。

分支顺序：`!ocr.ok` → `undefined`；`online?.enabled` 不成立 → `"本机识别"`；再按 `level` 三态取文案（`full`/`degraded` 带上 `online.concurrency`，`local` 固定一句）；其余值 → `"在线识别"`。

`ProbeTile` 组件与其余四张瓷片**不动**（不加点击、不加展开、不改样式）。

探不到时的实际显示（已对照 `page.tsx:39-42` 核实）：卡片传入的 `probe` 没有 `error` 字段，`ProbeTile` 取 `probe.error ?? sub ?? '不可用'`——函数返回 `undefined` 后副行落组件默认的「不可用」，与右上角红色「异常」徽标一致（改动前这条分支靠旧副行兜底显示「副本 0/N 可用」，新行为是等价替换、不出现空白）。`probe.ok` 为真时函数恒返回非空串，`sub ?? '运行正常'` 的兜底不会触发。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd apps/web && pnpm test`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add apps/web/src/components/admin/health/ "apps/web/src/app/(main)/admin/health/page.tsx"
git commit -m "feat(web): 系统健康页 OCR 卡片副行改为说明当前由谁识别（本机/在线并发/已转本机）"
```

---

### Task 6: env 文档、部署与生产前置验证

**Files:**
- Modify: `services/ocr/.env.example`、`apps/api/.env`（注释）、`CLAUDE.md`（OCR 段加在线模式与降级链一句）

**Interfaces:** 无新代码接口。生产前置项（未验证，上线闸门）：
1. 生产 OCR 容器出网验证：容器内 `curl https://api.deepseek.com/v1/tools/ocr` 可达（11-23 生产出口曾有拒连事件）。
2. 生产上行带宽实测（本机直连 9–23MB/s；生产未量）。
3. 生产 `erp-ocr` 镜像重打（requirements-prod.txt 加 httpx 后）；`DEEPSEEK_API_KEY` 分发到生产 `services/ocr/.env`。
4. 部署后验证：dev `OCR_ONLINE_ENABLED=1` 冒烟（小标书 → 日志见在线份数/engine=deepseek）→ 关开关回退纯本机再冒烟。

- [ ] **Step 1: 更新 .env.example 与 apps/api/.env 注释**（新 env 项照 Task 3/4 清单，逐项头顶注释）
- [ ] **Step 2: dev 冒烟**（`pnpm dev:kill && pnpm dev` 后验证；开关开/关各一次）
  - 关（缺省）：`/health` 的 `online.enabled=false`；`/ocr` 响应 `engine='local'`；健康页卡片副行显示「本机识别」。
  - 开：`/health` 的 `online` 为 `{enabled:true, level:'full', concurrency:12}`；小标书 `/ocr` 响应 `engine='deepseek'`、日志见在线份数；卡片副行显示「在线识别 · 12 路并发」。
  - 降档与回落两态在 dev 不好自然触发，**不在冒烟里假装验证**：这两态的文案由 Task 5 的纯函数测试钉住，透传由 Task 4 的聚合测试钉住；冒烟只确认真实链路上「关/开」两态与页面一致。
- [ ] **Step 3: 更新 CLAUDE.md OCR 段**（在线模式、降级链、开关 env 一行带过）
- [ ] **Step 4: 提交**

```bash
git add services/ocr/.env.example apps/api/.env CLAUDE.md
git commit -m "docs(ocr): 在线模式 env 文档与 CLAUDE.md 记法"
```

---

## 后续裁定（2026-11-30，同日）

5. **配置面全留 env、不加界面**（用户裁定「保持和其他服务一致」）：密钥（`DEEPSEEK_API_KEY`）与全部运行参数（开关/并发档/冷却/份上限）都在 `services/ocr/.env`，改后重启 OCR 服务生效；不新增系统管理页，不在界面上存密钥。
   - **不在界面上存密钥的结构理由**：OCR 服务是独立 Python 进程，无任何数据库依赖（`requirements*.txt`/`Dockerfile` 无 psycopg/asyncpg）——界面上存库就得给它加数据库驱动并分发金仓凭据，破坏「同一份 env、只重建一个容器」的部署形态。
   - **唯一界面改动 = 健康页「OCR 识别服务」卡片副行**，改为回答「扫描件现在由谁识别」。副行文案：
     - 开关关闭（缺省）/ 旧版服务无在线字段：`本机识别`
     - 在线开启、满档：`在线识别 · 12 路并发`
     - 在线降档：`在线识别 · 已降至 8 路并发`
     - 在线开启但已回落本机：`在线识别暂不可用，已转本机识别`
     - 服务探不到：副行落瓷片默认的「不可用」（右上角同时是红色「异常」），不对够不到的服务声称任何档位
     - 档位值前端不认识（新前端对旧服务混部）：只说 `在线识别`，不拼并发数
   - **文案沿革**：初稿沿用卡片原写法「副本 1/1 可用 · 在线识别 已开启（12 并发）」，用户否决——「副本 1/1 可用」是运维术语、单实例下恒为 1/1 不携带信息，且与右上角徽标重复；「已降级」「回落」不够白话。定稿去掉副本计数与分数，改说「由谁识别」，降档说「已降至」，回落说「已转本机识别」。名称用「在线识别」不写厂商名（用户裁定）。
   - 界面改动仅此一行副行文字，瓷片不加点击、不加展开、不改样式。
   - **数据链三段现状（核对实际代码）**：服务端 `/health`（`main.py:105-116`）无在线字段 → API `probeReplicas()`（`ocr.service.ts:197-207`）**丢弃 health 响应体**只取 `res.ok`+延迟 → `HealthReport.components.ocr`（`health-aggregate.service.ts:24`）只有副本数 → 前端副行写死（`health/page.tsx:129`）。三段都要动，全部落在已有任务的文件上，不新增文件。

6. **知识库不走在线**（用户裁定「同意，知识库不走在线」，2026-11-30）：知识库后台解析（`knowledge-parse.processor.ts`）恒用本机引擎，不受在线开关影响；其余调用方按开关走在线。与 11-26「知识库只在内网识别」的既有口径一致。
   - **落点是调用方，不是 `document-parser`**（核对实际代码）：`document-parser.parse()` 被三类调用方共用——知识库后台解析（`knowledge-parse.processor.ts:91`，唯一传 `strictOcr: true` 的）、审查文件上传（`tender-review.controller.ts:496`）、项目管理字段提取（`project-management.service.ts:7017/7593/7597`）。在 `document-parser` 内一刀切会把审查和项目管理也挡在线外。做法 = `ParseOptions` 加 `engine?: 'local'`，**只** `knowledge-parse.processor.ts` 一处传 `engine: 'local'`（Task 4）。
   - **为什么（三条依据均对照代码/数据核实）**：
     1. 知识库的瓶颈不在识别。识别文本落库后走「切块 → 向量化」，嵌入 676 块在 4 核上约 1 小时（`knowledge-parse.processor.ts` 注释），本机识别 59 页约 1 分钟——在线把识别缩到几秒，使用者感觉不到。
     2. 在线输出带格式标记，会原样进知识库。`text_recognition` 输出含 Markdown 标题与 HTML `<table>`（样本 140 页中 91 页带标题标记）；而 `content` 原样落 `KnowledgeFile.content`、原样 `splitter.split`、原样 `embed`（`knowledge-parse.processor.ts:104-123`）——标记会进向量与检索片段。要走在线须先解决「去标签」，那是独立的一块工作。
     3. 与严格失败语义相冲。知识库是 `strictOcr` 严格模式（11-10 生产事故后加）；在线约 5% 的页复读、约 0.4% 的页最终由本机补识——同一文件里两种格式风格混存，对「一次读完即弃」的用途无妨，对长期存储反复检索的知识库是持续的不一致。
   - **撤回一条依据**：我方最初还提过「重建索引会重复付费识别」，核对后不成立——`reindex` 只拿已存 `file.content` 重新切块嵌入（`knowledge.service.ts:285`），不重新识别。重复识别只发生在重新解析/重试时。此条不作依据。
   - **现状数据**（本机库只读查询，2026-11-30）：知识库 9 个文件，PDF 4 份——2 份政策文件有文字层（不走识别）、1 份 59 页扫描投标文件（重复入库 2 次，约 515KB/页，现由本机识别）。在线识别实际只会影响这 1 份。
   - **重新评估的触发条件**（写在这里备查，非本计划范围）：知识库开始大量放几百页扫描件、本机识别成为实际等待瓶颈；或要用在线「版式识别」把表格转成结构化块以提升检索——那是另一个项目。
   - 连带：待裁定项 1（知识库是否纳入在线 + 是否去标签）就此关闭。

7. **单页图片默认不走在线**（用户裁定，2026-11-30）：证件录入、手写备忘等单页图片恒用本机引擎。理由：本机单页冷启动 0.9 秒快于在线 4.4 秒，且免费；在线的优势在整本扫描件的批量吞吐，单页用不上。
   - **落点**：服务端 `_ocr_image` 不加在线分支（`/ocr` 的非 PDF 请求与现在完全一致）；消费端 `OcrService.ocrImage` 签名保持 3 参、不加 `engine`、不调用 `getOcrMode()`、请求体不带 `engine`、缓存固定本机桶（Task 4）。
   - **用测试钉住**（Task 4 的 `ocrImage always uses the local engine` describe，3 条）：不探测服务端模式、签名恒 3 参（加第 4 参会在编译期报错）、只读写本机桶。将来若要让图片走在线，须由用户重新裁定，不是改个开关的事。

## 待用户裁定（计划外决策点）

全部已裁定（2026-11-30），无遗留：

1. ~~知识库路径是否纳入在线~~——**不走在线**（后续裁定第 6 条）；「去标签」随之不需要回答。
2. ~~降级恢复策略~~——**5 分钟冷却、等当前在飞上传结束、自动升回 12**（裁定记录第 2 条已更新为定稿语义）。
3. ~~单页图片走在线~~——**默认不走**（证件录入、手写备忘恒用本机引擎）。`_ocr_image` 不加在线分支；`OcrService.ocrImage` 恒本机口径（Task 4 已按此设计：缓存固定本机桶、不探测服务端模式）。

---

## 执行记录（2026-12-01）

本计划已于 2026-12-01 按「子代理驱动」方式实施完毕：每个任务一名新的实现者、过一次任务评审，全部任务完成后做整分支终审与一波修复。**本节记录实际落地与上面任务正文的出入——读任务正文时以本节为准**（正文保留原样，便于对照）。任务正文里的步骤框没有逐个勾选——进度当时记在子代理驱动的账本里，账本已随工作区删除；六个任务的步骤均已执行，与正文不一致之处同样记在本节。

### 落地状态

- 分支 `feat/ocr-online-deepseek` 开工时的基点是 main `40b6da92c`；合回前先变基到当时的本地 main（``3c4ef91eb`（期间变基三次：`db510ef5d` → `92060104f` 前后 → `3c4ef91eb`，提交编号随之变化，内容不变）`），再快进合回，合回后 main = ``611f32355`（随后 CLAUDE.md 单独一笔 = `5a713f0d7`）`，未推送——本地 main 领先 origin/main 47 个提交（含其他会话的提交，推送由用户定）。
- 提交共 37 个：6 个任务 20 个（``9f982f8d4`` … ``2356686bc``）；终审修复波 8 个（``a26a47eb6`` … ``a78b3eaac``）；页面注释修复波 9 个（``bc2b11834` … `611f32355`（第一轮 9 个 + 评审后补充 E/F/G 与文档 5 个）`）。变基只换了提交编号，各提交的内容与变基前逐文件相同。
- 共改动 25 个文件，+8369 / −144 行（对 3c4ef91eb 的净差），落在 `water-erp/services/ocr/`、`water-erp/apps/api/src/local-ai/`（`ocr.service.ts`）、`water-erp/apps/api/src/system-config/`（健康聚合）、`water-erp/apps/api/src/knowledge/`（知识库恒用本机引擎）、工作台健康页与两份 `.env.example`。没有数据库迁移，没有改依赖锁定文件。

### 验证（在合回的那个提交上亲跑）

| 项 | 结果 |
|---|---|
| OCR 服务单测（`services/ocr` 下 `python -m unittest discover`） | 230 条全过（开工前 159 条） |
| API 单测（`apps/api`，jest 全量） | 396 套件 / 5644 条 全过 |
| 工作台单测（`apps/web`） | 292 条 = 288 过 / 4 跳 |
| 类型检查（API、工作台）、eslint（改动的 API 文件）、文案闸、`git diff --check` | 通过 |
| 独立复核（控制者另写夹具，不依赖实现者的用例） | 三个上传点逐对象解压查哨兵：通过；88 份与 754 份本机真实 PDF 构建前后逐对象比对：源文档被改动 0、两次构建结构不同 0、上传件字段与源文件不同 0 |
| 离线起服冒烟（备用端口、假端点） | 三场景通过：开关关=本机识别、无告警；开关开+端点拒连=第 1 个请求降到 8 路、第 2 个请求转本机，强制本机的请求不碰在线；端点是 http=按未启用处理 |
| dev 冒烟（合回后，真端点，本机合成的扫描件） | 两阶段通过——**关**：本机识别、六页内容全对、探测正确读到 online 段；**开**（真端点）：`engine=deepseek`、六页全对、2.2 秒（本机约 3 秒）、第二次 1ms 命中缓存（按引擎分桶，两把钥匙）、`engine=local` 的请求恒走本机、服务日志各一行（端点 200 + 批次统计 + 引擎归因）。结束后已恢复 env、服务重启回「未启用」、冒烟缓存钥匙已清 |

### 任务正文与实际落地不符之处

**文件清单**

- 六个任务的文件清单都漏了 `services/ocr/Dockerfile` 的 `COPY` 行。`main.py` 引入新模块 `online_ocr.py` 后，生产镜像不带它就会启动即 `ModuleNotFoundError`。已在 Task 6 补上；早于该日期构建的镜像不含此文件，须重新构建。
- Task 4 还改了 `apps/api/src/system-config/health-aggregate.service.ts`（把 `/health.online` 透传给健康页）及其用例。
- Task 5 实际改的是 `health-api.ts`、`health-api.test.ts`、`page.tsx` 三个文件。
- Task 6 还改了 `docker-compose.ocr.yml`、`.dockerignore` 与 `ARCHITECTURE.md` 的多处旧说法；两份 `requirements*.txt` 在 Task 1 就加了 `httpx>=0.28,<0.29` 并给 PyMuPDF 定了下限。

**接口与行为**

- Task 1 与 Task 2 的分界：降级状态的基础与「成功页 + 失败区间」的返回结构（单份失败不抛异常）落在 Task 1，Task 2 只补升档逻辑与复读页补救。
- 页号是文档内的 1 起始序号：客户端收「本子 PDF 首页在原文档里的页号」，响应 `pages[].page` 与现有本机路径同口径。
- 失败按**批**判定，不按份：一批里出现过「不可用」才记一次（一次请求内最多记一次，补发一轮不重复计），否则出现过 429 记一次降档；连续两批不可用才回落本机。
- 复读页补救顺序是：版式识别重发 → 另存图片重发 → 两步都败才删去重复的废字兜底；删废字得到的半页不算救回，这一页再交本机引擎，本机也认不出字才保留半页。正文写的顺序（先删废字）与 11-26 的校准事实相反——复读文本在循环之前通常只有约一半真实内容。
- 升档只在进程内没有任何在线请求时尝试，补救重发也算请求未结束（新请求 12 路加旧请求的补救会顶到账号并发上限）。
- 启用要三个条件同时成立：`OCR_ONLINE_ENABLED=1`、密钥非空、端点是 https；端点是 http 时按未启用处理并在启动日志告警。引擎是 opendataloader 时不走在线。
- 客户端不做份内重试：第一轮结束后把失败的区间补发一轮（出现过 429 先等至多 5 秒），超时的区间不补发、直接落本机；连接阶段单独 15 秒超时。
- 响应顶层 `engine`：至少一页的最终文本非空且来自在线才是 `deepseek`，在线页与本机页混合的批次也是 `deepseek`，否则 `local`。它是缓存分桶的路由键——本机桶只存零在线产出的结果，「知识库只读本机桶」才成立。
- 在线返回空文本的页交本机复核：本机认出字就用本机文本；空白页不计入任何一方的产出。
- 降级状态机的时间基准统一成毫秒。正文写的 `time.monotonic()` 是秒，接上真时钟后「5 分钟冷却」会变成约 83 小时。
- 降档并发大于满档并发时夹紧并告警，不抛错（低配机器把并发调小是合法配置）。
- 新增正文没有的旋钮 `OCR_ONLINE_MAX_INFLIGHT_MB`（缺省 1000）：在线档在飞请求体的总字节预算，进程内所有计算共用；批量路径对整个文件只建一个上传体。预算按请求体字节计、不是内存上限——满预算时进程内存等待应答期间约 1.1–1.5 GB、峰值约 2.1–3.0 GB（2026-12-01 本机实测，见 `ARCHITECTURE.md` §8.2）。
- 某一批重试耗尽、最终失败之后不再派发新批（与取消同等的停止条件）。
- 页数探测请求的超时用本机档；模式探测读的 `/health` 与 `/ocr` 请求走同一个副本池轮询。
- 删去了 Task 3 的 `test_online_failure_falls_back_local`（它与「连续两次才回落」矛盾）。
- 健康卡片探不到识别服务时显示的是工作台主线的「文字识别无法访问」；本计划只保证这种情况下返回空、不对够不到的服务声称档位。
- Task 6 只改 env 文档与部署文件；dev 冒烟与 CLAUDE.md 提交挪到合回 main 之后做。

### 终审结论与遗留

- 整分支终审：0 条严重、4 条重要、9 条次要 → 修复波 8 个提交 → 范围化复审：全部处理，没有新增严重或重要问题。
- **页面注释随页外发**（终审发现，用户裁定合回前修）：重建上传用子 PDF 时，页面上的注释整条跟着走——便签正文、批注人、批注文字、外链地址、页面级文件附件、表单字段上的动作与悬浮说明、多媒体类注释都会进上传内容。修复后上传的子 PDF 不带：
  - 文档元数据与文档级内嵌文件；
  - 整条不带的注释：链接、便签、页面文件附件、多媒体类，以及任何没列进白名单的类型；
  - 留下来的批注与字段上的动作与脚本、悬浮说明、批注文字、批注人、回复关系、关联文件；
  - 不显示的注释与表单字段——注释标志带 Invisible、Hidden、NoView 任一位的（隐藏的自由文本文字画在外观流里，去掉几个键拦不住）。字段标志里没有隐藏位，值 2 是「必填」，这样的字段照常显示、照常带；
  - 签名域的签名值（签署人、签署时间、原因、地点、联系方式、证书），换成一个空的签名字典——直接置 null 的话，MuPDF 会丢开签章外观另画一个写着 SIGN 的；种子值与缺省值也不带；
  - 表单字典上除显示所需的六个键以外的键（整份表单的 XML 定义 `XFA`、关联文件、计算顺序等）；
  - 没被追加的页上随上级字段带进来的兄弟字段。

  修复过程中控制者用独立夹具复核，另发现并一并修掉一处正确性缺陷：PyMuPDF 1.28.2 的 `insert_pdf` 不是只读的——源文档的表单字典是间接对象时，它会把里面的 `Fields` 清空，同一份源文档第二次重建起表单字段全丢（分份时第 2 份起、补发一轮、复读页补救都受影响）。现在每次追加前把相关对象抄下、追加后写回，源文档逐对象与构建前相同。这一波另有一名新的评审者审过：一名全新评审者整波评审=通过（严重 0、重要 0、次要 9、⚠️ 5 项由控制者逐项补核——含 796 份本机真实 PDF 上的独立保真与外发核对）；修复轮（E/F/G）范围化复审=E/F/G 与文档四项全部落实、无新的严重或重要问题（唯一新发现=一处文档措辞与代码矛盾，已更正）。
  回归用例按上传的原始字节（解压后）断言——只查「注释列表里还有没有」查不出「删了但没回收」的假修。
- **仍会随页上传、本波没有处理（留待定夺）**：图片等资源对象上的附属信息（XObject 的 `Metadata`/`PieceInfo`/`OPI`、字体上的同类键）、图片流内部的元数据（EXIF、XMP、注释段）、隐藏图层里与被盖住的页面内容、内容流里的隐藏文字、未执行的 Redact 下面的原文。它们属于页面内容与其资源，是「让识别服务看见页面」这件事本身的一部分。本机 88 份真实标书的 2508 个图片对象上这类键为 0。要处理的话需要另开一轮（图片需重新编码、隐藏图层需先裁定取舍）。
  - **2026-12-01 的裁定与复核**：用户当晚裁定不另开轮（「真实标书都是扫描件，不存在上面的东西」）。裁定时控制者给出的语料佐证是错的——那一版普查按 xref 号跨文档去重，不同文档里同号的图片被当成同一张跳过，796 份实际只看了 317 张，因而得出「全是 CCITT/JBIG2、没有 JPEG」的结论。同晚修正后把全部页重数了一遍（本机 `桌面/procurement`、`下载`、`文档` 三个目录：796 份 PDF、11,738 页、8,578 个页面图片）：
    - JPEG 4,907 张（57%），CCITT/JBIG2/原始采样 3,669，JPEG2000 2，PNG 0；
    - 流内带附属段的图片：注释段 256、EXIF 23、XMP 19，分布在 32 份文件里；其中 258 张落在会送识别的页上。抽查 4 份（每份至多 40 页），经现行的 `build_upload_pdf` 这些段原样进了上传件；
    - 段里装了什么只数了字段类型、只看了打码后的形态，没有读具体值：EXIF 只有分辨率、方向、像素尺寸（4 张），没有设备型号、软件、时间，GPS 为 0；XMP 只有图像编辑软件写下的「派生自」记录（上级文档编号、实例编号、软件名与版本、操作系统平台）；注释段是纯 ASCII 短串，三种形态，主体是编码库名称与版本一类。**通道存在，但本机语料里没有发现定位、设备、个人信息。**
    - 图片对象字典上的附属键（`Metadata`/`PieceInfo`/`OPI`/`EXIF`）全部语料为 0——这一条原来的判断成立。
    - 范围限制：语料是本机三个目录，不代表生产数据；手机拍摄的照片可能带定位。
    **是否补一轮剥离 JPEG 附属段，待用户据此重新确认。**
    - **2026-12-01 用户裁定「推送后补」；12-02 已补**（分支 `feat/ocr-upload-image-metadata`；方案
      `specs/2026-12-01-ocr-upload-image-stream-metadata-design.md`、计划 `plans/2026-12-01-ocr-upload-image-stream-metadata.md`）：
      JPEG 的 EXIF、XMP、Photoshop 段、注释段与 EOI 之后的字节，JPEG 2000 容器里四个必需盒子以外的（含图片头里的子盒子）都按
      字节剥掉——上面「图片需重新编码」的判断不成立，按字节删段不用重新编码。这一轮按「全部图片对象」口径重数（796 份、10,696
      个图片对象，JPEG 5,848 张，其中带附属段的 307、EOI 之后有字节的 1,732）；实现经生产分片入口在全语料上核过：改写 2,713 张、
      独立复查无残留 2,713、逐张解码像素一致 2,713、抛错 0。没做的边界项与裁定见该分支的方案与 `services/ocr/ARCHITECTURE.md` §3。
- **缓存条目上限**：200 页的在线批结果可能超过 `OCR_CACHE_MAX_ENTRY_KB`（2048 KB）而不留存缓存。用户裁定先都不动，启用生产后看日志里 `OCR cache skip store` 出现的频率再定（届时两条路：在 API 的环境配置里调高上限，或让批条目不重复存文本）。
- 仍未验证、不在本计划范围：
  - 带签章的真实标书没有做过在线识别（dev 冒烟用的是本机合成的样本）；「空签名字典」对识别端那边阅读器的画法没有验证，只在 MuPDF 上验过；
  - 未签名的签名域那一支只有合成样本覆盖（本机语料里 0 个）；
  - OCR 的 Python 单测不在 CI 里跑；
  - ~~`ARCHITECTURE.md` 里 `pnpm dev:ocr` 的命令写法（2026-11-19 起实为 `scripts/services-up.sh ocr`）与 `/health` 字段清单的旧不准确、`ocr_engine.py` 里惰性 `import fitz` 的弃用提示、`health-aggregate.service.ts` 里「同一副本」的注释~~——2026-12-01 傍晚已全部更正（`869c7e668`）；同批还把 `ARCHITECTURE.md` 的全部 `文件:行号` 引用对回现行代码（`eb812a6a5`），并清掉 `ocr_engine.py` 里的 PM2 旧说法（`1bc12756f`、`2fbc246a3`）；
  - 模式探测的告警没有并发去重（冷启动时多个文件同时到达会各探一次、各告警一条——读代码得出，未实测）；
  - 复读页补救（`main.py` 的 `_remediate_repeat_pages`）在 `asyncio.gather` 的生成式里逐页同步构建单页子 PDF，页多时占事件循环线程——既有小疵，本计划未改。
- 生产启用前的验证（`ARCHITECTURE.md` §8.2）没有做，仍是上线闸门。
