# 识别服务日志可读性（请求可辨识）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 识别容器的日志一眼看出每个识别请求是谁调的、什么文件、哪一段、怎么识别、完成了什么，并发请求分得清；默认输出不再被明细行和 `200 OK` 淹没，排查时一个环境变量恢复明细。

**Architecture:** 识别服务新增 `reqlog.py`——请求号、请求上下文（`ContextVar`）、挂在根 handler 上的请求号前缀过滤器、开始／完成／失败行、级别；端点收口，四条识别路径各在自己的结束处打完成行；访问行过滤器扩到成功的 `POST /ocr`。接口的识别客户端发 `/ocr` 时带 `source`、`doc_name` 两个文本字段，标签只登记在 `local-ai/ocr-sources.ts`，18 处调用点各带标签、读源码守卫钉住；接口另打一行整份汇总。

**Tech Stack:** Python 3.10、`logging`（`Filter`、`ContextVar`）、FastAPI 0.115、`unittest`；TypeScript／NestJS、jest。

**Spec:** `water-erp/docs/superpowers/specs/2026-12-11-ocr-log-readability-design.md`

## Global Constraints

- 不动识别逻辑：`/ocr` 响应体、缓存键、在飞合并键、超时、降档、逐页来源标记都不变；`source`／`doc_name` 不进任何键、不进响应。
- 日志里不得出现页面识别文本、密钥、请求头——`test_main.py`／`test_online_ocr.py` 里断言哨兵不进日志的用例不改，改完必须还绿。
- 日志自身出错不得让识别请求失败：过滤器与 `reqlog` 每个对外的打行函数都吞掉自身异常。
- 客户端断开（`asyncio.CancelledError`）不打完成行也不打失败行，照旧上抛。
- 新旧任意顺序兼容：不带两个字段的请求照常；带了字段的请求打到旧版服务也不报错（已验证旧端点忽略多余字段）。
- 既有英文技术行不改措辞，只调级别、加请求号前缀。新行的格式按规格第一节第 3 条逐字（全角竖线 `｜`、间隔点 `·`、全角括号）。
- 不带来源的调用形态逐字不变：`ocrPdf(buffer, maxPages)` 仍是两个实参，`processFile`／`fillSparsePages` 同；解析器交给 `ocrPdf` 的第 4 参仍是 `undefined` 或 `{ engine: 'local' }`（既有用例钉着：`file-processor.spec.ts:151`、`document-parser-progress.spec.ts:29/36/170/178`）。
- 版本号只在 `main.py` 的 `app = FastAPI(title="OCR Service", version="…")` 那一行；两份编排与 Dockerfile 头注释里的标签与它一致（`test_dockerfile.ImageVersionTest` 守着）。
- 在隔离工作区 `.worktrees/ocr-log-readability`、分支 `feat/ocr-log-readability` 上做；只 `git add` 明确的文件路径；提交信息末尾 `Co-Authored-By: Claude Code <noreply@anthropic.com>`；**不推送**，合回本地 main 前先问用户。
- 命令（下文 `<工作区>` 指 `/home/asus/桌面/ERP/.worktrees/ocr-log-readability/water-erp`）：
  - 识别服务单测：`cd <工作区>/services/ocr && PY=/home/asus/桌面/ERP/water-erp/services/ocr/.venv/bin/python && $PY -m unittest discover`（工作区没有 venv，借主检出的；起点 475 条 OK，2026-12-11 实测 20.8 秒）。
  - 接口单测：`cd <工作区>/apps/api && node_modules/.bin/jest <范围>`；类型检查 `node_modules/.bin/tsc --noEmit -p tsconfig.json`。不在 `apps/api` 里用 `pnpm exec`／`pnpm test`。
  - 读源码的 jest 用例一律用 `test/helpers/strip-comments` 的 `stripComments`（经 `../../test/helpers/strip-comments` 引入），不自己写去注释。

## Review Focus

规格隐含、各任务的主体用例不碰、最容易伤到使用方的五种情形——各由括号里的用例钉住：

1. 失败原因里带换行（PDF 库的报错常是多行）→ 失败行仍是一行（任务 1 `test_fail_lines` 的多行原因一段）。
2. 根上挂着两个 handler（将来有人再加一个）→ 请求号前缀不重复（任务 1 `test_a_record_passing_two_root_handlers_is_tagged_once`）。
3. 几百 MB 的上传算指纹挡住事件循环 → `/health` 在识别开始前就卡住（任务 2 `test_fingerprint_is_computed_off_the_event_loop`）。
4. OpenDataLoader 引擎那条路径（生产用 rapid，没人跑）漏了完成行（任务 2 `test_opendataloader_engine_logs_the_same_two_lines`）。
5. 守卫两头出错——把 `JSON.parse` 当成文档解析器（误报，闸一上线就红），或接收者不叫 `ocrService` 的调用点搜不到（漏报，2026-12-11 出设计时就漏过三处）（任务 9 的阳性对照）。

## 文件清单

| 文件 | 动作 | 职责 |
|---|---|---|
| `services/ocr/reqlog.py` | 新建 | 请求号、请求上下文、前缀过滤器、开始／完成／失败行、级别与清洗 |
| `services/ocr/test_reqlog.py` | 新建 | `reqlog` 的用例；两个测试辅助 `root_lines`／`messages`（`test_main.py` 复用） |
| `services/ocr/main.py` | 修改 | 调 `reqlog.install()`；端点收口；四条路径的完成行；汇总行与 `Extracted pages` 降 DEBUG；访问行过滤器扩规则 |
| `services/ocr/online_ocr.py`、`ocr_engine.py` | 修改 | 只调级别（规格第一节第 5 条的表） |
| `services/ocr/test_main.py`、`test_online_ocr.py` | 修改 | 新用例；既有用例随级别改捕获级别、改解析完成行 |
| `services/ocr/Dockerfile`、`docker-compose.yml`、`docker-compose.ocr.yml`、`.env.example`、`ARCHITECTURE.md` | 修改 | COPY 加模块；版本 1.4.2；配置与文档 |
| `apps/api/src/local-ai/ocr-sources.ts` | 新建 | 来源标签的唯一登记处 `OCR_SOURCES` |
| `apps/api/src/local-ai/ocr.service.ts` | 修改 | 请求带 `source`／`doc_name`；整份汇总行；既有行带标注 |
| `apps/api/src/local-ai/ocr.service.spec.ts`、`ocr-sources.spec.ts` | 修改／新建 | 客户端用例；守卫用例 |
| `apps/api/src/knowledge/services/document-parser.service.ts`、`document-parser-ocr-label.spec.ts` | 修改／新建 | 解析器透传 |
| `apps/api/src/ai-bid-analysis/utils/file-processor.ts`、`file-processor.spec.ts` | 修改 | 文件处理器透传 |
| 9 个调用点文件（见任务 8 的表）与 5 份相关 spec | 修改 | 带来源 |

---

## 开工准备（不提交）

工作区已建好（分支 `feat/ocr-log-readability`，基点 `c8d2173dd`），但还没有依赖。

- [ ] **接依赖**：不跑任何安装命令（装包会剪共享 store）。把主检出的 `node_modules` 硬链接复制进来；Prisma 生成客户端换成真副本（否则在工作区里跑 `prisma generate` 会覆盖主检出共用的那份）；`apps/api/.env` 真拷一份（`pnpm verify` 的 `db:validate` 要读）。

```bash
WT=/home/asus/桌面/ERP/.worktrees/ocr-log-readability/water-erp
MAIN=/home/asus/桌面/ERP/water-erp
cp -al "$MAIN/node_modules" "$WT/node_modules"
for d in apps/api apps/web apps/public-portal apps/supplier-portal-next apps/expert-portal \
         apps/bid-portal apps/assistant apps/bigscreen apps/mobile-portal \
         packages/client packages/config packages/shared packages/ukey; do
  cp -al "$MAIN/$d/node_modules" "$WT/$d/node_modules"
done
STORE="node_modules/.pnpm/$(cd "$MAIN/node_modules/.pnpm" && ls -d '@prisma+client@*' | head -1)/node_modules"
rm -rf "$WT/$STORE/.prisma" "$WT/$STORE/@prisma"
cp -a "$MAIN/$STORE/.prisma" "$MAIN/$STORE/@prisma" "$WT/$STORE/"
cp "$MAIN/apps/api/.env" "$WT/apps/api/.env" && chmod 600 "$WT/apps/api/.env"
```

副本与主检出共用 inode：**别改 `node_modules` 里的任何文件**。链接在 `git status` 里显示为未跟踪，永远不要 `git add -A`。

- [ ] **基线**

Run: `cd "$WT/services/ocr" && /home/asus/桌面/ERP/water-erp/services/ocr/.venv/bin/python -m unittest discover 2>&1 | tail -3`
Expected: `Ran 475 tests` / `OK`。

Run: `cd "$WT" && pnpm --filter @water-erp/shared build && pnpm --filter @water-erp/config build && pnpm --filter @water-erp/ukey build && pnpm --filter @water-erp/client build && cd apps/api && node_modules/.bin/tsc --noEmit -p tsconfig.json && node_modules/.bin/jest src/local-ai src/knowledge/services/document-parser-progress.spec.ts src/ai-bid-analysis/utils/file-processor.spec.ts 2>&1 | tail -6`
Expected: 四个包构建成功；tsc 无输出；jest 全绿。

---

### Task 1: `reqlog.py` 骨架

**Files:**
- Create: `water-erp/services/ocr/reqlog.py`
- Create: `water-erp/services/ocr/test_reqlog.py`

**Interfaces:**
- Produces（后续任务都按这些名字调）：

```python
SOURCE_MAX_CHARS = 40          # 来源限长（字）
DOC_NAME_MAX_CHARS = 80        # 文档名限长
REASON_MAX_CHARS = 200         # 失败原因限长
def log_safe(value: str, limit: int) -> str        # 按 / 与 \ 取最后一段；去 Unicode 类别 C* 的字符；去首尾空白；超长截断加「…」
def fingerprint_of(content: bytes) -> str         # SHA-256 十六进制前 8 位
def route_label(*, is_pdf: bool, engine: str, health: dict, opendataloader: bool = False) -> str
def resolve_level(raw: str | None) -> int         # DEBUG／INFO／WARNING／ERROR，不分大小写；未设或非法 → INFO（非法告警一次）
def set_level(level: int) -> None                 # 根 logger 级别；httpx：级别不高于 DEBUG 时 INFO，否则 WARNING
def install() -> None                             # 幂等：set_level(resolve_level(os.environ.get("OCR_LOG_LEVEL"))) ＋ 根 handler 挂前缀过滤器
def current() -> RequestLog | None
def open(*, source: str, doc_name: str, upload_name: str, client: str, page_range: str | None, route: str) -> contextvars.Token
def start(*, size: int, fingerprint: str) -> None  # 读完上传内容、算完指纹后调
def count_local_pages(pages: list[dict]) -> tuple[int, int, int]     # (文字层页, 本机认出字的页, 空白页)
def done_pdf(*, total: int, processed: int, chars: int, online: int = 0, local: int = 0, blank: int = 0,
             repeat: int = 0, attention: int = 0, text_layer: int = 0) -> None
def done_count_only(*, total: int) -> None
def done_image(*, chars: int) -> None
def fail(exc: BaseException, *, upload_name: str = "", empty: bool = False) -> None
def close(token: contextvars.Token | None) -> None
```

- 行都经 `logging.getLogger("main")` 打（与 `main.py` 同一个 logger，`assertLogs("main")` 抓得到）。没有打开的请求时，`start`／`done_*`／`fail` 什么都不做（既有用例直接调 `_ocr_pdf` 之类，不受影响）。
- 模块导入没有副作用（不装过滤器、不设级别）；`main.py` 导入时才调 `install()`。

- [ ] **Step 1: 写失败的用例**（`test_reqlog.py`，类 `ReqLogTest`）

文件头 `import main`（保证与进程内一致：`basicConfig` 的根 handler 在），再 `import reqlog`。`setUp` 把请求号计数器拨回 1、把「非法级别已告警」的标志拨回 False：`patch.object(reqlog, "_counter", itertools.count(1))`、`patch.object(reqlog, "_level_warned", False)`。

两个模块级辅助（`test_main.py` 也要用）：

```python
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
```

用例（期望值里的 `[#0001]` 是拨回 1 之后的第一号；用时靠 `reqlog.current().started -= 秒数` 拨出来）：

- `test_log_safe_keeps_only_the_file_name_without_control_chars`：
  `log_safe("C:\\dir\\投标 文件.pdf", 80) == "投标 文件.pdf"`、`log_safe("/a/b/扫描件.pdf", 80) == "扫描件.pdf"`、`log_safe("a\tb\nc\u200bd\re", 80) == "abcde"`、`log_safe("x" * 100, 80) == "x" * 80 + "…"`、`log_safe("", 80) == ""`。
- `test_fingerprint_is_the_first_8_hex_of_sha256`：`fingerprint_of(b"") == "e3b0c442"`；`fingerprint_of(b"abc") == hashlib.sha256(b"abc").hexdigest()[:8]`。
- `test_route_label`（`on = {"enabled": True, "level": "full", "concurrency": 12}`、`down = {"enabled": True, "level": "local", "concurrency": 0}`、`off = {"enabled": False, "level": "full", "concurrency": 12}`）：

  | 入参 | 期望 |
  |---|---|
  | `is_pdf=False, engine="auto", health=on` | `本机（图片）` |
  | `is_pdf=True, engine="local", health=on` | `本机（调用方指定）` |
  | `is_pdf=True, engine="auto", health=off` | `本机（在线未启用）` |
  | `is_pdf=True, engine="auto", health=down` | `本机（在线暂不可用）` |
  | `is_pdf=True, engine="auto", health=on` | `在线（12 路）` |
  | `is_pdf=True, engine="auto", health=on, opendataloader=True` | `本机` |

- `test_resolve_level_and_an_invalid_value_warns_once`：`"DEBUG"`／`"debug"` → `logging.DEBUG`，`"Warning"` → `logging.WARNING`，`""`／`None` → `logging.INFO`；`"errror"` → `logging.INFO`，连调两次只出一条含 `OCR_LOG_LEVEL` 的 WARNING（`assertLogs("main", level="WARNING")`）。
- `test_start_line_segments`（`root_lines("main")` 里跑）：`content = b"\x00" * (1024 * 1024)`；`open(source="采购文件审查", doc_name="/x/PDF合并.pdf", upload_name="document.pdf", client="172.19.0.6", page_range="1-200", route="在线（12 路）")` 后 `start(size=len(content), fingerprint=fingerprint_of(content))`、`close(token)`。`messages(out) == ["INFO:main:[#0001] 识别开始｜来源 采购文件审查｜来自 172.19.0.6｜文件 PDF合并.pdf（上传名 document.pdf）｜1.0 MB｜指纹 <指纹>｜范围 1-200｜方式 在线（12 路）"]`。再核三种缺省：来源空 → `来源 未注明`；`client=""` → `来自 ?`；`doc_name` 与上传名都是 `scan.pdf`、`page_range=""` → `文件 scan.pdf｜…｜范围 整份｜`（没有括注）。
- `test_done_lines`（每条各自 `open`，拨好用时，打完 `close`；表驱动，断言 `messages(out)` 恰一行）：

  | 调用 | `open` 的差别 | 期望 |
  |---|---|---|
  | `done_pdf(total=955, processed=200, chars=41230, online=200, repeat=12, attention=1)` | 缺省 | `INFO:main:[#0001] 识别完成｜PDF合并.pdf｜第 1-200 / 955 页｜在线 200 页·本机 0 页·空白 0 页｜复读补救 12 页｜需对照原件 1 页｜41230 字｜164.7 秒` |
  | `done_pdf(total=4, processed=4, chars=8210, text_layer=4)` | `doc_name=upload_name="a.pdf"`, `page_range=""` | `…识别完成｜a.pdf｜共 4 页｜文字层 4 页｜8210 字｜0.0 秒` |
  | `done_pdf(total=955, processed=200, chars=100, local=200)` | `page_range=""` | `…识别完成｜PDF合并.pdf｜第 1-200 / 955 页｜在线 0 页·本机 200 页·空白 0 页｜100 字｜0.0 秒`（`max_pages` 截断也写成「第 a-b / N 页」） |
  | `done_pdf(total=3, processed=3, chars=100)` | `page_range=""` | `…识别完成｜PDF合并.pdf｜共 3 页｜100 字｜0.0 秒`（没有逐页来源时不写方式页数——OpenDataLoader 路径） |
  | `done_count_only(total=955)` | `page_range=""`，用时 0.3 | `…识别完成｜PDF合并.pdf｜只数页数｜共 955 页｜0.3 秒` |
  | `done_image(chars=356)` | `doc_name="签名.png"`, `upload_name="x.png"`，用时 1.2 | `…识别完成｜签名.png｜图片 1 张｜本机｜356 字｜1.2 秒` |

- `test_fail_lines`（都是 WARNING／ERROR，带前缀）：
  - `fail(HTTPException(status_code=422, detail="PDF page range extraction failed: boom"))` → `WARNING:main:[#0001] 识别失败｜PDF合并.pdf｜范围 1-200｜HTTP 422｜原因 PDF page range extraction failed: boom`。
  - 多行原因：`detail="PDF page range extraction failed: line1\nline2\tend"` → `…｜原因 PDF page range extraction failed: line1 line2 end`（折成一行）；超过 200 字截断加 `…`。
  - `fail(RuntimeError("boom"))` → 恰一行 `ERROR:main:[#0001] 识别失败｜PDF合并.pdf｜范围 1-200｜未预期异常 RuntimeError`，且抓到的文本里有堆栈（`"RuntimeError: boom" in out.getvalue()`）。
  - `fail(asyncio.CancelledError())` → 没有行。已打过 `done_pdf` 之后再 `fail(HTTPException(400, "x"))` → 没有新行。
  - 没有打开的请求：`fail(HTTPException(status_code=400, detail="Empty file"), upload_name="scan.pdf", empty=True)` → `WARNING:main:识别失败｜scan.pdf（空文件）｜范围 整份｜HTTP 400｜原因 Empty file`（没有前缀）。
- `test_lines_inside_a_request_carry_its_number_and_outside_do_not`：`root_lines("online_ocr")` 里依次打 `info("before")`、`open(…)`、`info("inside %s", "x")`、`close(token)`、`info("after")` → `["INFO:online_ocr:before", "INFO:online_ocr:[#0001] inside x", "INFO:online_ocr:after"]`。
- `test_a_record_passing_two_root_handlers_is_tagged_once`：再往根上挂一个带同样过滤器（`reqlog._RequestPrefix()`）与格式 `%(levelname)s:%(name)s:%(message)s` 的 `StreamHandler`（`addCleanup` 摘掉）；请求内打一行 `info("once")` → 两个 handler 各打出 `INFO:online_ocr:[#0001] once`（恰一个前缀）。
- `test_default_level_hides_httpx_and_debug_restores_it`：`set_level(logging.INFO)` 后 `(根级别, httpx 级别) == (INFO, WARNING)`；`set_level(logging.DEBUG)` 后 `== (DEBUG, INFO)`；`finally` 里 `set_level(logging.INFO)`。另：`patch.dict(os.environ, {"OCR_LOG_LEVEL": "DEBUG"})` 下 `install()` → 根级别 DEBUG；去掉该变量再 `install()` → INFO。
- `test_a_broken_request_object_never_breaks_logging`：`open` 后把 `reqlog.current().no` 改成 `object()`（格式化会抛）；`root_lines("online_ocr", "main")` 里打 `info("still logged")`、调 `done_pdf(total=1, processed=1, chars=1)` 与 `fail(RuntimeError("x"))` 都不抛，`"INFO:online_ocr:still logged" in messages(out)`。
- `test_count_local_pages`：`[{"source": "text-layer", "text": "字"}, {"source": "ocr", "text": " 认出 "}, {"source": "ocr", "text": " \n"}]` → `(1, 1, 1)`。

- [ ] **Step 2: 跑一遍确认是红的**

Run: `cd <工作区>/services/ocr && $PY -m unittest test_reqlog`
Expected: ERROR——`ModuleNotFoundError: No module named 'reqlog'`。

- [ ] **Step 3: 实现 `reqlog.py`**

- `RequestLog` 数据类：`no, source, doc_name, upload_name, client, page_range, route, started, done=False`。`_current: ContextVar[RequestLog | None]`，`_counter = itertools.count(1)`。`open` 取号、清洗 `source`/`doc_name`/`upload_name`/`client`/`page_range`（`page_range` 用 `log_safe(page_range or "", 40)`）、置上下文、返回 token；`close` 做 `_current.reset(token)`（`None` 时不做事）。
- 前缀过滤器 `_RequestPrefix(logging.Filter)`：上下文里有请求且 `record.msg` 是字符串时加 `[#号] `（4 位，至少）。在 `record` 上记 `ocr_request_no`，已是同一个号就不再加（两个 handler 的情形）。整个函数体包在 `try/except Exception` 里，恒返回 `True`。
- `start`／`done_*`／`fail`：没有打开的请求就返回；函数体包在 `try/except Exception` 里；`done_*` 打完置 `done=True`。文件段：`doc_name` 非空且不等于 `upload_name` → `f"{doc_name}（上传名 {upload_name}）"`，否则 `upload_name`。页段：有 `page_range` → `第 {page_range} / {total} 页`；`processed < total` → `第 1-{processed} / {total} 页`；否则 `共 {total} 页`。方式页数三段恒在一起，只在 `online + local + blank > 0` 时出现；`文字层`／`复读补救`／`需对照原件` 三段只在大于 0 时出现。用时 `f"{time.monotonic() - started:.1f} 秒"`。
- `fail`：`HTTPException` → WARNING，原因取 `exc.detail`（`" ".join(log_safe(str(detail), 400).split())[:REASON_MAX_CHARS]`，超长加 `…`）；其它 `Exception` → `logger.error(…, exc_info=exc)`；`BaseException` 里不是 `Exception` 的（`CancelledError`）→ 不打。文件段：有打开的请求按上面的规则；没有 → `log_safe(upload_name)`，`empty=True` 时后缀 `（空文件）`。`done` 已置位 → 不打。
- `route_label`：`opendataloader` → `本机`；非 PDF → `本机（图片）`；`engine == "local"` → `本机（调用方指定）`；`not health["enabled"]` → `本机（在线未启用）`；`health["concurrency"] <= 0` → `本机（在线暂不可用）`；否则 `在线（{concurrency} 路）`。
- `set_level`：`logging.getLogger().setLevel(level)`；`httpx` 按上面的规则。`install`：先 `set_level`，再把过滤器挂到根上现有的每个 handler（幂等——模块级标志，只挂一次）。
- `resolve_level`：`logging.getLevelName(name.strip().upper())`，结果是整数才算认得；认不得告警一次（模块级标志 `_level_warned`）并回 `INFO`。

- [ ] **Step 4: 跑一遍确认是绿的，再做变异核对**

Run: `$PY -m unittest test_reqlog`
Expected: 12 条 OK。

变异核对（每个变异体都要看到指名道姓的红，改回去再绿）：

| 变异 | 该红的用例 |
|---|---|
| `log_safe` 去掉「去控制字符」那一步 | `test_log_safe_keeps_only_the_file_name_without_control_chars` |
| `_RequestPrefix.filter` 去掉 `try/except` | `test_a_broken_request_object_never_breaks_logging` |
| `_RequestPrefix.filter` 去掉「已是同一个号就不再加」 | `test_a_record_passing_two_root_handlers_is_tagged_once` |
| `set_level` 的 httpx 分支反过来 | `test_default_level_hides_httpx_and_debug_restores_it` |
| `fail` 里 `done` 已置位还照打 | `test_fail_lines` |

- [ ] **Step 5: 全量**

Run: `$PY -m unittest discover 2>&1 | tail -3`
Expected: `Ran 487 tests` / `OK`（475 ＋ 12）。

- [ ] **Step 6: 提交**

```bash
git add water-erp/services/ocr/reqlog.py water-erp/services/ocr/test_reqlog.py
git commit -m "feat(ocr): 请求级日志的骨架——请求号、前缀过滤器、开始/完成/失败行、级别与清洗" \
  -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: 端点接入——开始行、失败行、两个新字段、本机各路径的完成行

**Files:**
- Modify: `water-erp/services/ocr/main.py`（`logging.basicConfig` 之后、访问行过滤器之前调 `reqlog.install()`；`ocr_file`；`_ocr_pdf`／`_ocr_image`／`_parse_pdf_opendataloader` 的末尾与只数页数的早返回；`Extracted pages` 那一行；fastapi 的 import 加 `Request`）
- Modify: `water-erp/services/ocr/Dockerfile:65`（COPY 加 `reqlog.py`）
- Test: `water-erp/services/ocr/test_main.py`（新类 `RequestLogTest`，放在 `RescueDeadlineConfigTest` 之后；`OnlineHttpWiringTest` 加一条；顶部 `import itertools`、`import threading`，`from unittest.mock import … AsyncMock`，`import reqlog`，`from test_reqlog import messages, root_lines`）

**Interfaces:**
- Consumes: 任务 1 的全部。
- Produces: `ocr_file(file, dpi, max_pages, page_range, engine, source: str = Form(""), doc_name: str = Form(""), request: Request = None)`；`_ocr_pdf`／`_ocr_image`／`_parse_pdf_opendataloader` 的签名不变。

- [ ] **Step 1: 写失败的用例**（`test_main.py`）

类 `RequestLogTest(_OnlineTestCase)`，`setUp` 里 `self.disable_online()`、`self.patch_main("_run_ocr_batch", _LocalOcr())`。辅助：

```python
@staticmethod
def lines(logs, keyword: str) -> list:
    """assertLogs 捕获的 main 行里带 keyword 的，去掉「级别:main:」前缀。"""
    return [m for line in logs.output for m in [line.partition(":main:")[2]] if keyword in m]
```

- `test_local_pdf_logs_a_start_line_and_a_done_line`：`self.ocr(marker_pdf(3), source="知识库解析", doc_name="/x/采购文件.pdf", page_range="2-3")`（`assertLogs("main", level="INFO")`）。
  开始行恰一行、逐字等于 `识别开始｜来源 知识库解析｜来自 ?｜文件 采购文件.pdf（上传名 scan.pdf）｜{len(content)/1024/1024:.1f} MB｜指纹 {reqlog.fingerprint_of(content)}｜范围 2-3｜方式 本机（在线未启用）`；完成行恰一行，以 `识别完成｜采购文件.pdf｜第 2-3 / 3 页｜在线 0 页·本机 2 页·空白 0 页｜` 开头、含 `f"{len(body['text'])} 字"`、以 ` 秒` 结尾。
- `test_text_layer_only_and_blank_pages_in_the_done_line`：`mixed_pdf(2, [1, 2])` → 完成行以 `识别完成｜scan.pdf｜共 2 页｜文字层 2 页｜` 开头，且 `_run_ocr_batch` 没被调；换成 `_LocalOcr(text="", numbered=False)` ＋ `marker_pdf(2)` → 以 `识别完成｜scan.pdf｜共 2 页｜在线 0 页·本机 0 页·空白 2 页｜` 开头。
- `test_count_only_request_logs_its_own_line`：`self.ocr(marker_pdf(5), max_pages=0, source="AI 辅助评标·采购文件")` → 带「识别」的行恰两行，第二行以 `识别完成｜scan.pdf｜只数页数｜共 5 页｜` 开头。
- `test_image_request_logs_its_own_line`：PIL 存一个 4×4 的 PNG；`_Upload(png, filename="memo-ink.png", content_type="image/png")`，`_run_ocr_single` 换成回 `"签名"` 的协程；`main.ocr_file(file=…, dpi=150, max_pages=10, page_range=None, engine="auto", source="专家手写备忘识别", doc_name="备忘.png")`（表单参数要逐个传：直接调函数时 `Form(缺省)` 给的是 `FormInfo` 对象，不是值）。开始行含 `文件 备忘.png（上传名 memo-ink.png）｜0.0 MB｜` 与 `｜范围 整份｜方式 本机（图片）`；完成行恰一行 `识别完成｜备忘.png｜图片 1 张｜本机｜2 字｜… 秒`（前缀逐字到「字」为止）。
- `test_old_callers_see_unnamed_source_and_the_upload_name`：`self.ocr(marker_pdf(2), max_pages=0)`（不带两个新字段）→ 开始行以 `识别开始｜来源 未注明｜来自 ?｜文件 scan.pdf｜` 开头，没有括注。
- `test_upload_name_is_sanitized_too`：`_Upload(marker_pdf(2), filename="..\\..\\etc\\evil\t.pdf")` ＋ `max_pages=0` → 开始行里是 `文件 evil.pdf｜`。
- `test_lines_of_interleaved_requests_carry_their_own_number`：`_Gated(_LocalOcr)`——`__call__` 里先 `logging.getLogger("online_ocr").info("inner")`、`entered.set()`，再等 `gate`，然后照常返回。`patch.object(reqlog, "_counter", itertools.count(7))`；`root_lines("main", "online_ocr")` 里起慢请求 A（`marker_pdf(2), source="采购文件审查"`，`asyncio.create_task`），等 `entered` 后插一个数页数请求 B（`marker_pdf(4), max_pages=0, source="AI 辅助评标·采购文件"`），再 `gate.set()`、等 A。抓到的行里带 `识别` 或 `inner` 的依次是下面五条（`…` 是各自的大小、指纹与用时，不逐字比）：

  ```
  INFO:main:[#0007] 识别开始｜来源 采购文件审查｜来自 ?｜文件 scan.pdf｜…
  INFO:online_ocr:[#0007] inner
  INFO:main:[#0008] 识别开始｜来源 AI 辅助评标·采购文件｜来自 ?｜文件 scan.pdf｜…
  INFO:main:[#0008] 识别完成｜scan.pdf｜只数页数｜共 4 页｜… 秒
  INFO:main:[#0007] 识别完成｜scan.pdf｜共 2 页｜在线 0 页·本机 2 页·空白 0 页｜… 秒
  ```
- `test_context_is_cleared_when_the_request_ends`：`root_lines("main")` 里 `await self.ocr(marker_pdf(2), max_pages=0)`，随后在同一协程里 `logging.getLogger("main").info("outside")` → 最后一行是 `INFO:main:outside`（没有前缀）；`reqlog.current() is None`。
- `test_invalid_page_range_logs_a_failure_line_and_still_raises`：`self.ocr(marker_pdf(3), page_range="5-2", source="采购文件审查", doc_name="a.pdf")` → 抛 `HTTPException`（`status_code == 400`）；`lines(logs, "识别失败") == ["识别失败｜a.pdf｜范围 5-2｜HTTP 400｜原因 Invalid page_range for 3 pages: 5-2"]`，该记录 `levelno == logging.WARNING`。
- `test_unexpected_error_logs_an_error_line_with_traceback`：`patch.object(main, "_ocr_pdf", AsyncMock(side_effect=RuntimeError("boom")))` → 照抛 `RuntimeError`；`lines(logs, "识别失败") == ["识别失败｜scan.pdf｜范围 整份｜未预期异常 RuntimeError"]`，记录 `levelno == logging.ERROR`、`exc_info` 不是 `None`。
- `test_empty_file_logs_a_failure_line_without_a_start_line`：`self.ocr(b"")` → 抛 400；`lines(logs, "识别") == ["识别失败｜scan.pdf（空文件）｜范围 整份｜HTTP 400｜原因 Empty file"]`。
- `test_a_cancelled_request_logs_neither_done_nor_failure`：`_ocr_pdf` 换成抛 `asyncio.CancelledError` 的协程 → 照抛；带「识别」的行只有开始行。
- `test_the_new_fields_do_not_change_the_response`：`marker_pdf(3)` 带不带 `source`／`doc_name` 各请求一次，两个响应体相等。
- `test_page_range_extraction_line_is_debug`：`page_range="1-2"` 请求一次——`assertLogs("main", level="INFO")` 下没有 `Extracted pages`；`level="DEBUG"` 下恰一行 `Extracted pages 1-2 from 3 total pages`、`levelno == logging.DEBUG`。
- `test_fingerprint_is_computed_off_the_event_loop`：包一层 `fingerprint_of` 记下执行时的 `threading.get_ident()`（`patch.object(reqlog, "fingerprint_of", spy)`）；`await self.ocr(marker_pdf(2), max_pages=0)` 后恰记了一个线程号，且不等于 `threading.main_thread().ident`。
- `test_opendataloader_engine_logs_the_same_two_lines`：`patch_main("ENGINE_NAME", "opendataloader")`；`get_pdf_parser` → 一个 `Mock`（`parse_pdf_local.return_value = ("全文", [{"page": 1, "text": "全文"}])`）；`_is_scanned` → `False`；`get_hybrid_pool` → `None`；`patch.object(main, "_pdf_page_count", return_value=1)`；`self.ocr(b"%PDF", source="采购文件审查")`。开始行以 `｜方式 本机` 结尾；完成行以 `识别完成｜scan.pdf｜共 1 页｜2 字｜` 开头。

`OnlineHttpWiringTest` 加一条（经真实 multipart）：

- `test_source_and_doc_name_arrive_through_the_real_form`：`self.disable_online()`；`_run_ocr_single` 换成回 `"图"` 的协程；`self.post(data={"source": "知识库\t解析", "doc_name": "C:\\dir\\采购文件.pdf"}, filename="document.pdf", content=marker_pdf(2))` → 200；开始行含 `来自 testclient｜`、`来源 知识库解析｜`、`文件 采购文件.pdf（上传名 document.pdf）｜`。

- [ ] **Step 2: 跑一遍确认是红的**

Run: `$PY -m unittest test_main.RequestLogTest test_main.OnlineHttpWiringTest`
Expected: 带新字段的用例报 `TypeError: ocr_file() got an unexpected keyword argument 'source'`；其余断言「识别开始／识别完成」的用例因为一行都没有而 FAIL。

- [ ] **Step 3: 改 `main.py`**

- `import reqlog`；`logging.basicConfig(level=logging.INFO)` 之后一行 `reqlog.install()`（必须在它后面：`.env` 由 `ocr_engine` 在导入时载入）。fastapi 的 import 加 `Request`。
- `ocr_file`：签名按 Interfaces。读完 `content`、判完 `is_pdf` 之后开请求：

  ```python
  token = None
  try:
      if not content:
          raise HTTPException(status_code=400, detail="Empty file")
      is_pdf = ...
      token = reqlog.open(source=source, doc_name=doc_name, upload_name=filename,
                          client=request.client.host if request is not None and request.client else "",
                          page_range=page_range, route=reqlog.route_label(
                              is_pdf=is_pdf, engine=engine, health=_online_health(),
                              opendataloader=ENGINE_NAME == "opendataloader"))
      fingerprint = await asyncio.get_running_loop().run_in_executor(None, reqlog.fingerprint_of, content)
      reqlog.start(size=len(content), fingerprint=fingerprint)
      # ↓ 原分发逻辑原样搬进来，一个字不改
      if is_pdf: ...
      else: return await _ocr_image(content)
  except BaseException as exc:
      reqlog.fail(exc, upload_name=filename, empty=not content)
      raise
  finally:
      reqlog.close(token)
  ```

  位置注意：空文件在开请求之前就抛，所以只有失败行。`source`／`doc_name` 进 `reqlog.open` 前先归一——不是 `str` 就当空串（用例直接调函数、没传这两个参数时拿到的是 `Form("")` 的 `FormInfo` 对象；2026-12-11 在 fastapi 0.115.12 上实测）。docstring 补一句两个新字段的说明。
- 完成行（四处，都在拼响应的地方）：
  - `_ocr_pdf` 末尾：`text_layer, local, blank = reqlog.count_local_pages(pages)` → `reqlog.done_pdf(total=original_page_count, processed=len(pages), chars=len(text), text_layer=text_layer, local=local, blank=blank)`（`text` 就是响应里那一份）。
  - `_ocr_image` 末尾：`reqlog.done_image(chars=len(text))`。
  - `_ocr_pdf` 与 `_parse_pdf_opendataloader` 里只数页数的早返回前：`reqlog.done_count_only(total=original_page_count)`。
  - `_parse_pdf_opendataloader` 末尾：`reqlog.done_pdf(total=original_page_count, processed=len(pages), chars=len(full_text))`（`parser is None` 那一支落到 `_ocr_pdf`，不用另打）。
- `Extracted pages {start_page}-{end_page} from {total_pages} total pages` 改 `logger.debug`。
- `Dockerfile` 第 65 行的 COPY 加 `reqlog.py`（头注释里 2026-12-11 那段后面补一句：`COPY` 增加 `reqlog.py`）。

- [ ] **Step 4: 跑一遍确认是绿的**

Run: `$PY -m unittest test_main.RequestLogTest test_main.OnlineHttpWiringTest test_dockerfile`
Expected: 全 OK。

- [ ] **Step 5: 全量**

Run: `$PY -m unittest discover 2>&1 | tail -3`
Expected: `Ran 504 tests` / `OK`（487 ＋ 17；既有用例不受影响：它们不打开请求，`done_*` 不做事）。

- [ ] **Step 6: 提交**

```bash
git add water-erp/services/ocr/main.py water-erp/services/ocr/Dockerfile water-erp/services/ocr/test_main.py
git commit -m "feat(ocr): 每个识别请求一行开始、一行完成或失败——请求内带请求号，收 source 与 doc_name" \
  -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 3: 在线路径的完成行与各级别调整

**Files:**
- Modify: `water-erp/services/ocr/main.py`（`_recognize_online` 末尾加完成行、原汇总行降 DEBUG；只数页数的早返回）
- Modify: `water-erp/services/ocr/online_ocr.py`（只改级别：`remediate page=…` 的九条 INFO 与 `all steps failed` 的 WARNING、`upload images stripped` → DEBUG）
- Modify: `water-erp/services/ocr/ocr_engine.py`（`OCR progress` 两处 → DEBUG）
- Test: `water-erp/services/ocr/test_main.py`、`test_online_ocr.py`

**Interfaces:**
- Consumes: 任务 1 的 `done_pdf`、`done_count_only`、`set_level`、`root_lines`。
- Produces: 测试辅助 `_OnlineTestCase.done_counts(logs) -> dict`（解析完成行）。

- [ ] **Step 1: 写失败的用例**

`test_main.py`：

- `_OnlineTestCase` 加 `done_counts(logs)`：取 `logs.output` 里含 `识别完成｜` 的唯一一行（恰一行），按 `｜` 切段后解析——`共 (\d+) 页`／`第 [\d-]+ / (\d+) 页` → `total`；`(文字层|在线|本机|空白|复读补救|需对照原件) (\d+) 页` → 以名字为键的整数；`(\d+) 字` → `chars`；没出现的段不设键（读端用 `.get(key, 0)`）。
- `summary_counts` 里加交叉核对：解析完汇总行后，另调 `done_counts` 断言 `online`／`local`／`blank`／`repeat`／`text_layer` 五个键与汇总行同名键的整数相等。这样 20 处读汇总行的既有用例（复读页、空白页、预算用尽、横置页各种情形）顺带核了「完成行的数与汇总行一致」。
- `OnlineBranchTest` 加 `test_a_clean_online_request_done_line`（`enable_online()`、`install_client(FakeEndpoint())`、`marker_pdf(2)` 带 `source`／`doc_name="a.pdf"`）：完成行恰一行，以 `识别完成｜a.pdf｜共 2 页｜在线 2 页·本机 0 页·空白 0 页｜` 开头，不含 `复读补救`、`需对照原件`、`文字层`。
- 新类 `RequestVolumeTest(_OnlineTestCase)`，两条：
  - `test_default_level_shows_three_lines_and_no_200_ok`：`reqlog.set_level(logging.INFO)`；`root_lines("main", "online_ocr")` 里跑上面那个干净请求。以 `[#` 开头的行恰三行（开始行、含 `[online-ocr] batch shards=`、以 ` 识别完成｜a.pdf｜` 开头的完成行），三行的请求号相同；`"\n".join(messages(out))` 里没有 `200 OK`。
  - `test_debug_level_brings_the_details_back`：`reqlog.set_level(logging.DEBUG)`、`root_lines("main", "online_ocr", level=logging.DEBUG)` 里跑同一个请求。有一行以 `DEBUG:main:[#` 开头并含 `[online-ocr] engine=deepseek level=`；有一行含 `HTTP Request: POST ` 与 `200 OK`。两条的 `finally` 里都 `reqlog.set_level(logging.INFO)`。
- 新类 `ProgressLogLevelTest`：`ocr_engine.ocr_images` 对 12 张 8×8 的图（`get_engine` → `Mock()`，`_ocr_single` → 回 `"x"` 的函数，`_thread_pool` → `ThreadPoolExecutor(max_workers=1)`）在 `assertLogs("ocr_engine", level="DEBUG")` 下返回 12 个 `"x"`；`OCR progress` 的两条记录是 `OCR progress: 10/12 pages`、`OCR progress: 12/12 pages`，`levelno` 都是 `logging.DEBUG`。

`test_online_ocr.py`（只改捕获级别、加级别断言，不改被断言的措辞）：

| 位置 | 现在 | 改成 |
|---|---|---|
| `test_exhausted_returns_none` | `assertLogs("online_ocr", level="WARNING")` | `level="DEBUG"`；另断言含 `all steps failed` 的记录 `levelno == logging.DEBUG` |
| `test_a_spent_budget_sends_nothing` | `level="INFO"` | `level="DEBUG"` |
| `test_the_trim_fallback_still_works_once_the_budget_is_spent` | `level="INFO"` | `level="DEBUG"` |
| `test_remediation_logs_non_2xx_as_status_only_with_retry_after_seconds_for_429`（两处，断言 `logs.output[0]` 的） | `level="INFO"` | `level="DEBUG"` |
| `test_remediation_logs_malformed_2xx_as_payload_shape_only` | `level="INFO"` | `level="DEBUG"` |
| `test_one_log_line_counts_what_was_rewritten` | `level="INFO"` | `level="DEBUG"`；另断言该记录 `levelno == logging.DEBUG` |

另有一类只是「接住」补救链告警的 WARNING 捕获：降级后这些用例一行 WARNING 都没有，`assertLogs` 会报 `no logs of level WARNING or higher triggered`——同样改成 `level="DEBUG"`。已核过的六处：`test_online_ocr.py` 的 `test_no_budget_or_a_zero_one_keeps_the_whole_chain`、`test_every_step_failing_returns_none_without_raising_or_degrading`、`test_non_string_text_exhausts_chain_when_nothing_else_works`；`test_main.py` 的 `test_exhausted_repeat_page_falls_back_to_local`、`test_a_blank_online_page_the_chain_cannot_rescue_is_recognized_five_ways_and_flagged`、`test_once_the_rescue_budget_is_spent_repeat_pages_go_straight_to_the_local_multipass`（都是 `self.assertLogs("online_ocr", level="WARNING")` 那一个捕获；旁边的 `main` 捕获按上面「读汇总行」的规则改）。全量跑出同样报错的照此改；`batch failures`、配置告警那几处的 WARNING 不动。

- [ ] **Step 2: 跑一遍确认是红的**

Run（两条分开跑——`-k` 对同一条命令里的所有用例都生效，混在一起会把 `test_main` 的新用例筛掉）：
`$PY -m unittest test_main.RequestVolumeTest test_main.ProgressLogLevelTest test_main.OnlineBranchTest.test_a_clean_online_request_done_line`
`$PY -m unittest test_online_ocr -k test_exhausted_returns_none -k spent_budget -k trim_fallback -k remediation_logs -k one_log_line -k no_budget_or -k every_step_failing -k non_string_text_exhausts`
Expected: 第一条全 FAIL——在线请求没有完成行；缺省级别下多一行 INFO 汇总；`OCR progress` 还是 INFO。第二条里加了级别断言的三条 FAIL（`all steps failed`／`stripped` 的记录级别不对）；改了捕获级别的那几条此时还绿（降级在下一步）。

- [ ] **Step 3: 改代码**

- `_recognize_online` 末尾：`text = "\n\n".join(p["text"] for p in pages)`（响应里用这同一个 `text`），`reqlog.done_pdf(total=original_page_count, processed=len(pages), chars=len(text), online=online_count, local=local_count, blank=blank_count, repeat=sum(remediated.values()), attention=attention_count, text_layer=len(layer_pages))`；只数页数的早返回前加 `reqlog.done_count_only(total=original_page_count)`。
- `_recognize_online` 的汇总行 `logger.info("[online-ocr] engine=…` → `logger.debug`。
- `online_ocr.py`：`remediate page=%s: …` 的九条 `logger.info`、`all steps failed, falling back to local`、`upload images stripped …` → `logger.debug`。**不动**：`PNG render failed`（WARNING）、`remediate page=%s raised …`（`main.py`，WARNING）、朝向探测抛错的告警、`batch shards`（INFO）、`batch failures`（WARNING）。
- `ocr_engine.py`：`ocr_images` 里两条 `OCR progress` → `logger.debug`。
- `test_main.py` 里随级别改捕获：20 处「`assertLogs("main", level="INFO") as logs` 且 `logs` 之后交给 `summary_counts`／`summary_line`」改成 `level="DEBUG"`（汇总行降到 DEBUG 了）；`test_no_log_line_during_an_online_request_carries_a_response_body` 里对 `main` 与 `online_ocr` 的两个捕获改 `level="DEBUG"`（它断言汇总行与 `remediate page=1` 行都在；`httpx` 那个捕获不用动——`assertLogs` 自带级别）。

- [ ] **Step 4: 核对 20 处都改到了**

Run（打印「INFO 级捕获、却拿去读汇总行」的处数）:

```bash
cd <工作区>/services/ocr && $PY - <<'EOF'
import re
cur = None; cap = []; used = set()
for line in open("test_main.py", encoding="utf-8"):
    m = re.match(r"\s*def (test_\w+)", line); cur = m.group(1) if m else cur
    m = re.search(r'assertLogs\("main", level="(\w+)"\)\s+as\s+(\w+)', line)
    if m: cap.append((cur, m.group(1), m.group(2)))
    m = re.search(r"summary_(?:counts|line)\((\w+)", line)
    if m: used.add((cur, m.group(1)))
print(len([c for c in cap if c[1] == "INFO" and (c[0], c[2]) in used]))
EOF
```

Expected: `0`（改之前是 `20`，2026-12-11 在基点上实测）。

- [ ] **Step 5: 跑一遍确认是绿的，再全量**

Run: 同 Step 2 的命令。Expected: 全 OK。

Run: `$PY -m unittest discover 2>&1 | tail -3`
Expected: `Ran 512 tests` / `OK`。

- [ ] **Step 6: 提交**

```bash
git add water-erp/services/ocr/main.py water-erp/services/ocr/online_ocr.py water-erp/services/ocr/ocr_engine.py water-erp/services/ocr/test_main.py water-erp/services/ocr/test_online_ocr.py
git commit -m "feat(ocr): 在线请求的完成行；httpx、逐页补救、本机进度、原汇总行降到 DEBUG" \
  -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 4: 访问行规则扩到成功的 `POST /ocr`

**Files:**
- Modify: `water-erp/services/ocr/main.py`（访问行过滤器改名、规则扩成两类；类注释同步）
- Test: `water-erp/services/ocr/test_main.py`（`AccessLogTest`）

**Interfaces:**
- Produces: `main._SkipSuccessfulRoutineRequests(logging.Filter)`（原 `_SkipSuccessfulHealthProbe` 改名）；`filter` 返回 `False` = 不记。

- [ ] **Step 1: 改用例**

- 两处 `main._SkipSuccessfulHealthProbe` → `main._SkipSuccessfulRoutineRequests`。
- 规则表 `test_rule_only_drops_successful_get_health` 改名 `test_rule_drops_successful_health_probes_and_ocr_requests`，「识别请求」那一行拆成：

  | 说明 | args | 记不记 |
  |---|---|---|
  | 识别请求成功 | `("172.19.0.5:50314", "POST", "/ocr", "1.1", 200)` | 不记 |
  | 识别请求成功 201 | 同上形状，状态码 201 | 不记 |
  | 识别请求失败 422 | 同上形状，状态码 422 | 记 |
  | 识别请求失败 500 | 同上形状，状态码 500 | 记 |
  | 识别请求 3xx | 同上形状，状态码 307 | 记 |
  | 健康探测 3xx | `("127.0.0.1:1", "GET", "/health", "1.1", 307)` | 记 |
  | `/ocr` 带查询串 | `("172.19.0.5:1", "POST", "/ocr?x=1", "1.1", 200)` | 记 |
  | `GET /ocr` | `("127.0.0.1:1", "GET", "/ocr", "1.1", 200)` | 记 |
  | `POST /health` | `("127.0.0.1:1", "POST", "/health", "1.1", 200)` | 记 |
  | 路径多一段 | `("127.0.0.1:1", "POST", "/ocr/x", "1.1", 200)` | 记 |

  其余各行不变。（3xx 两行顺带补上上午评审留下的那条 Minor。）
- 真 uvicorn 用例改名 `test_real_uvicorn_keeps_every_line_but_successful_probes_and_ocr_requests`：迷你应用的 `/ocr` 状态码取自 `app.state.ocr_status`（初值 200）。`POST /ocr` 200 → 含 `"POST /ocr HTTP/1.1"` 的行数 0；`app.state.ocr_status = 422` 后再请求 → 恰 1 行、以 `422 Unprocessable Entity` 结尾；`/health` 与 `/openapi.json` 的四步不变。

- [ ] **Step 2: 跑一遍确认是红的**

Run: `$PY -m unittest test_main.AccessLogTest`
Expected: `AttributeError: module 'main' has no attribute '_SkipSuccessfulRoutineRequests'`；改名后跑，成功的 `POST /ocr` 两行与真 uvicorn 那条 FAIL。

- [ ] **Step 3: 改 `main.py`**

过滤器改名；`filter` 的判据改成：`(method == "GET" and path == "/health" or method == "POST" and path == "/ocr") and isinstance(status, int) and 200 <= status < 300` → 不记；其余照记（参数形状对不上的也照记）。类注释与上方那段说明同步成两类（成功的 `/ocr` 访问行由「识别完成」行接替；没进处理函数的 422／413 不是 2xx，照记）。

- [ ] **Step 4: 跑一遍确认是绿的，再全量**

Run: `$PY -m unittest test_main.AccessLogTest` → OK。`$PY -m unittest discover 2>&1 | tail -3` → `Ran 512 tests` / `OK`。

- [ ] **Step 5: 提交**

```bash
git add water-erp/services/ocr/main.py water-erp/services/ocr/test_main.py
git commit -m "feat(ocr): 访问日志不记成功的识别请求——规则扩成健康探测与 /ocr 两类" \
  -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 5: 版本 1.4.2 与识别服务文档

**Files:**
- Modify: `water-erp/services/ocr/main.py`（`version="1.4.2"`）
- Modify: `water-erp/services/ocr/docker-compose.yml:23`、`docker-compose.ocr.yml:26`、`Dockerfile:12-14`（标签 1.4.2）与头注释（补 `v1.4.2（2026-12-11）` 一段）
- Modify: `water-erp/services/ocr/.env.example`（watchdog 那一项之后加 `OCR_LOG_LEVEL`）
- Modify: `water-erp/services/ocr/ARCHITECTURE.md`

**Interfaces:**
- Consumes: 任务 1–4 的行为（文档照实现写）。

- [ ] **Step 1: 只改版本号，跑守卫确认是红的**

Run: `$PY -m unittest test_dockerfile.ImageVersionTest`
Expected: FAIL——三个文件里的标签还是 1.4.1。

- [ ] **Step 2: 三处标签对齐，跑守卫确认是绿的**

Run: 同上。Expected: OK。

- [ ] **Step 3: 文档**

- `Dockerfile` 头注释：v1.4.1 那段之后补一段 v1.4.2（请求级日志、两个新字段、级别、`reqlog.py` 进 COPY、成功的 `/ocr` 不记访问行）。
- `.env.example`（第 37 行之后）：

  ```
  # 日志级别：DEBUG / INFO（默认）/ WARNING / ERROR。默认每个识别请求只打一行开始、一行完成（或失败）；
  #   设 DEBUG 恢复明细——调 DeepSeek 的出站请求行、逐页补救、本机识别进度、在线汇总行。非法值按 INFO 并告警一次。
  # OCR_LOG_LEVEL=INFO
  ```

- `ARCHITECTURE.md`：
  - 第 3–4 行的日期与适用版本改 2026-12-11、v1.4.2；头部加一条变更摘要（指向 §6.3）。
  - §3.1 的 `POST /ocr  {file, dpi=150, max_pages=200, page_range=None, engine=auto}` 补 `, source="", doc_name=""`，下面加两行说明（都可省；旧调用方不带；只进日志）。
  - §6.1 表加 `OCR_LOG_LEVEL` 一行。
  - §6.2 之后新增 `### 6.3 日志：请求行、级别与查法`——行格式照规格第一节第 3 条；级别表照第 5 条；查法三条：`grep 识别完成` 看全部请求、`grep '识别开始.*<指纹>'` 找一份文档的各批（指纹 = 上传内容的 SHA-256 前 8 位，与接口缓存键的前 8 位相同）、`OCR_LOG_LEVEL=DEBUG` 恢复明细；访问行两类成功的都不记。
  - §8.1 文件清单加 `reqlog.py`、`test_reqlog.py` 两行；§8.3 加一条：接口随请求带 `source`（唯一登记处 `apps/api/src/local-ai/ocr-sources.ts`）与 `doc_name`，整份文档的汇总在接口日志里（`OCR 整份完成: [来源] 文件名 · N 页 · N 批 · …`）。
  - §12：`日志前缀 [online-ocr]` 那行改成「默认只见 `batch shards=`／`batch failures`，汇总行降到 DEBUG；每个请求看 `识别开始`／`识别完成`」；`日志里找不到 GET /health … 200 OK` 那行扩成两类并改过滤器名；加三行——「找一份文档的各批」「恢复明细」「来源显示未注明」（调用方没带 `source`，按任务 9 的守卫补）。

- [ ] **Step 4: 全量**

Run: `$PY -m unittest discover 2>&1 | tail -3`
Expected: `Ran 512 tests` / `OK`。

- [ ] **Step 5: 提交**

```bash
git add water-erp/services/ocr/main.py water-erp/services/ocr/docker-compose.yml water-erp/services/ocr/docker-compose.ocr.yml water-erp/services/ocr/Dockerfile water-erp/services/ocr/.env.example water-erp/services/ocr/ARCHITECTURE.md
git commit -m "chore(ocr): 版本 1.4.2，两份编排与 Dockerfile 的标签对齐，文档补请求级日志" \
  -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 6: 接口——来源登记处、识别客户端带两个字段、整份汇总行

**Files:**
- Create: `water-erp/apps/api/src/local-ai/ocr-sources.ts`
- Modify: `water-erp/apps/api/src/local-ai/ocr.service.ts`
- Test: `water-erp/apps/api/src/local-ai/ocr.service.spec.ts`

**Interfaces:**
- Produces:

```ts
// ocr-sources.ts
export const OCR_SOURCES = {
  knowledgeParse: '知识库解析',
  tenderReview: '采购文件审查',
  pmiAttachment: '项目附件解析',
  historyImport: '历史项目导入',
  aiBidTender: 'AI 辅助评标·采购文件',
  aiBidBidder: 'AI 辅助评标·投标文件',
  scoreStandard: '评分标准编制',
  expertFile: '专家库文件分析',
  expertIntake: '专家证件识别录入',
  expertMemo: '专家手写备忘识别',
  tenderWriteImport: '招标文件编写·导入识别',
} as const;
export type OcrSourceKey = keyof typeof OCR_SOURCES;

// ocr.service.ts
export interface OcrRequestOptions {
  engine?: 'local';
  source?: string;   // 来源功能标签——取 OCR_SOURCES 里的值；只进识别服务日志
  docName?: string;  // 文档显示名（识别服务日志用）；缺省时识别服务显示上传文件名
}
export type OcrLogLabel = Pick<OcrRequestOptions, 'source' | 'docName'>;
ocrPdf(buffer, maxPages?, onProgress?, options?: OcrRequestOptions)
ocrImage(buffer, mimeType, filename, options?: OcrLogLabel)   // 没有 engine——图片恒本机
```

- 私有方法的末参一律加 `label?: OcrLogLabel`：`ocrPdfCached`／`ocrPdfUncached`／`ocrPdfBatched`（排在 `intent` 之后），`ocrPdfSingle`／`ocrPdfBatchCached`／`getPdfPageCount`／`probeWithRetry`／`ocrPdfBatchWithRetry`（排在 `uploadBlob` 之后）。缓存键与在飞合并键的算法不动。

- [ ] **Step 1: 写失败的用例**（`ocr.service.spec.ts`）

模块级辅助（放在 `mockRecordingFetch` 旁边）：

- `captureOcrForms(run, totalPages = 100): Promise<Array<Record<string, string>>>`——把 `global.fetch` 换成桩：`/health` 回 `{}`；每个 `/ocr` 请求把表单字段记成一条（`file` 记成 `'FILE'`，其余取 `String(fd.get(key))`），`max_pages === '0'` 的回 `page_count: totalPages` 的空结果，其余回 1 页、文本 `'p'`；返回这次 `run()` 发出的全部表单。
- `wholeDocumentLines(log: jest.SpyInstance)`——`logger.log` 被调的消息里以 `OCR 整份完成: ` 开头的那些。

新 `describe('来源与文档名（2026-12-11 日志可读性）')`：

- `单批路径：带了就发，不带就不发`：`ocrPdf(Buffer.from('small'))` → `Object.keys(forms[0])` 为 `['file', 'max_pages']`；`ocrPdf(Buffer.from('small'), 50, undefined, { source: '采购文件审查', docName: 'PDF合并.pdf' })` → `forms[0]` 等于 `{ file: 'FILE', max_pages: '50', source: '采购文件审查', doc_name: 'PDF合并.pdf' }`（没有 `page_range`、`engine`）。
- `分批路径：数页数请求与每一批都带；强制本机时 engine 照旧`：`ocrPdf(Buffer.alloc(21 * 1024 * 1024), 0, undefined, { engine: 'local', source: '知识库解析', docName: 'a.pdf' })` → 4 个请求，`max_pages` 依次 `'0', '40', '40', '20'`，每个都带 `engine: 'local'`、`source: '知识库解析'`、`doc_name: 'a.pdf'`。
- `ocrImage：带 source 就发；doc_name 取 options.docName，没给就不发`：三种调用——`{ source: '专家手写备忘识别' }` → 只有 `source`；`{ source: '专家证件识别录入', docName: '营业执照.jpg' }` → 两个都有；不带 options → 键只有 `['file']`。
- `两个字段不进缓存键：同一份内容换来源照旧命中缓存`：带 Redis 桩；同一份缓冲先带「采购文件审查」再带「知识库解析」各请求一次 → 两次发出的请求数 `[1, 0]`。
- `整份汇总行：分批路径一行，既有行开头带标注`：`spyOn((svc as any).logger, 'log')`；`ocrPdf(Buffer.alloc(21 * 1024 * 1024), 0, undefined, { source: '采购文件审查', docName: 'PDF合并.pdf' })`（探测回 100 页 → 3 批）→ 整份行恰一条，匹配 `/^OCR 整份完成: \[采购文件审查\] PDF合并\.pdf · 100 页 · 3 批 · \d+ 字 · \d+\.\ds$/`；日志行里有一条以 `Batch OCR: [采购文件审查] PDF合并.pdf PDF has 100 pages` 开头、有一条匹配 `/^Batch 1\/3 complete: /`。
- `整份汇总行：单批路径`：`ocrPdf(Buffer.from('small'), 0, undefined, { source: '采购文件审查', docName: 'a.pdf' })` → 恰一条 `OCR 整份完成: [采购文件审查] a.pdf · 1 页 · 1 批 · 1 字 · <秒>s`；不带 options 的同样请求 → `OCR 整份完成: 1 页 · 1 批 · 1 字 · <秒>s`（没有方括号那段）。
- `缓存命中与在飞合并的跟随者不打整份行`：带 Redis 桩；同一份 21 MB 缓冲顺序请求两次 → 整份行 1 条；换一份缓冲 `Promise.all` 同时请求两次 → 整份行仍是 1 条（合计 2 条）。
- 第 987 行那条「签名恒 3 参」的用例改成：编译期断言第 4 参的类型里没有 `engine`（`type ImageOptions = NonNullable<Parameters<OcrService['ocrImage']>[3]>`；`const hasNoEngine: 'engine' extends keyof ImageOptions ? never : true = true`），运行期带 `{ source: … }` 请求一次、表单里没有 `engine`。

- [ ] **Step 2: 跑一遍确认是红的**

Run: `cd <工作区>/apps/api && node_modules/.bin/jest src/local-ai/ocr.service.spec.ts -t "来源与文档名" 2>&1 | tail -15`
Expected: 全 FAIL——表单里没有 `source`／`doc_name`，没有 `OCR 整份完成` 行。

- [ ] **Step 3: 实现**

- `ocr-sources.ts` 按 Interfaces。
- `ocr.service.ts`：类型按 Interfaces；模块级 `ocrLogTag(label)`——`[来源] `、`文件名 `，两者都没有回空串。`ocrPdf` 里 `options?.source || options?.docName` 时才造 `label`，一路传到 `ocrPdfSingle`（`if (label?.source) formData.append('source', label.source)`，`doc_name` 同）。
- 整份行：私有方法 `logWholeDocument(label, result, batches, startedAt)`，单批路径在 `ocrPdfUncached` 的 `return result` 前（`1 批`），分批路径在 `ocrPdfBatched` 末尾（`batches` 批）各调一次——这两处只有真正算的那一次调用走得到。
- 既有行：`ocrPdfUncached` 起这一趟计算的每一行开头加 `ocrLogTag(label)`——`Large PDF (…)`、`Batch OCR: PDF has …`、`Batch i/n: extracting pages …`、`Batch i/n complete: …`、`OCR request: …`、`OCR complete: …`，以及同一趟里的告警（探测失败、某批重试与最终失败）。标注为空串时这些行与现在逐字相同。
- `ocrImage`：`source` 带了就发；`doc_name` 仅当 `options.docName` 给了且不等于上传文件名时发（相等时识别服务缺省就显示上传名）。

- [ ] **Step 4: 跑一遍确认是绿的，再跑类型检查与这份 spec 全量**

Run: 同 Step 2 → 全 PASS；`node_modules/.bin/tsc --noEmit -p tsconfig.json` → 无输出；`node_modules/.bin/jest src/local-ai/ocr.service.spec.ts src/local-ai/ocr.service.probe.spec.ts 2>&1 | tail -5` → 全绿。

- [ ] **Step 5: 提交**

```bash
git add water-erp/apps/api/src/local-ai/ocr-sources.ts water-erp/apps/api/src/local-ai/ocr.service.ts water-erp/apps/api/src/local-ai/ocr.service.spec.ts
git commit -m "feat(ocr-client): 识别请求带来源与文档名，整份识别完成打一行汇总" \
  -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 7: 解析器与文件处理器透传

**Files:**
- Modify: `water-erp/apps/api/src/knowledge/services/document-parser.service.ts`
- Modify: `water-erp/apps/api/src/ai-bid-analysis/utils/file-processor.ts`
- Test: Create `water-erp/apps/api/src/knowledge/services/document-parser-ocr-label.spec.ts`；Modify `water-erp/apps/api/src/ai-bid-analysis/utils/file-processor.spec.ts`

**Interfaces:**
- Consumes: 任务 6 的 `OcrRequestOptions`、`OcrLogLabel`。
- Produces:
  - `ParseOptions` 加 `source?: string`；`parse(…, options?)`、`parseWithOcr(buffer, mimeType, fileName?, onProgress?, options?: ParseOptions)`；私有 `parsePdf(buffer, onProgress?, options?, fileName?)`、`parsePdfWithOcr(buffer, onProgress?, options?, fileName?)`、`parseImage(buffer, mimeType, fileName, options?)`、`ocrOptions(options?, fileName?)`（替换 `ocrEngineOption`）。
  - `fillSparsePages(ocrService, buffer, pages, maxPages, opts?: OcrLogLabel)`、`processFile(ocrService, buffer, fileName?, maxPages = OCR_UNLIMITED_PAGES, opts?: OcrLogLabel)`。
  - 规则：交给 `ocrPdf` 的第 4 参 = `{ …engine 选项, …source, …docName: 取文件名 }`，`engine` 与 `source` 都没有时是 `undefined`（不带来源的调用形态不变）；交给 `ocrImage` 的第 4 参 = `{ source, docName: 文件名 }`，没有时**不传第 4 个实参**。

- [ ] **Step 1: 写失败的用例**

`document-parser-ocr-label.spec.ts`（夹具照 `document-parser-progress.spec.ts` 的 `mkParser`：`pdf-parse` 桩成 `{ text: '稀', numpages: 100 }`，`ocr.ocrPdf` 回 `'OCR 正文'.repeat(60)`；`ocrImage` 回 `{ text: '图文字' }`）：

- `parse 带来源：第 4 参是 engine 选项、source 与文件名`：`parse(Buffer.from('scan'), 'application/pdf', '扫描件.pdf', undefined, { strictOcr: true, engine: 'local', source: OCR_SOURCES.knowledgeParse })` → `ocrPdf` 收到 `(any Buffer, OCR_UNLIMITED_PAGES, undefined, { engine: 'local', source: '知识库解析', docName: '扫描件.pdf' })`。
- `只带来源时没有 engine 键`：`{ source: OCR_SOURCES.tenderReview }` → 第 4 参 `{ source: '采购文件审查', docName: '扫描件.pdf' }`。
- `parseWithOcr 透传`：`parseWithOcr(Buffer.from('scan'), 'application/pdf', '扫描件.pdf', undefined, { source: OCR_SOURCES.pmiAttachment })` → `(any Buffer, OCR_UNLIMITED_PAGES, undefined, { source: '项目附件解析', docName: '扫描件.pdf' })`。
- `图片：ocrImage 第 4 参带来源与文件名；不带时仍是三个实参`：`parse(Buffer.from('png'), 'image/png', 'a.png', undefined, { source: OCR_SOURCES.expertIntake })` → `(any Buffer, 'image/png', 'a.png', { source: '专家证件识别录入', docName: 'a.png' })`；不带 options → `toHaveBeenCalledWith(any Buffer, 'image/png', 'a.png')`。
- `乱码恢复那一路也带`：`pdf-parse` 回 `{ text: 'A'.repeat(500) + '\uFFFD', numpages: 5 }`，`parse(…, 'g.pdf', undefined, { source: OCR_SOURCES.historyImport })` → 第 4 参 `{ source: '历史项目导入', docName: 'g.pdf' }`。

`file-processor.spec.ts` 新 `describe`（`opts = { source: OCR_SOURCES.aiBidBidder, docName: '测试供应商·技术标' }`）：

- `扫描件：ocrPdf 第 4 参带来源与显示名`：`processFile(ocrStub([{ page: 1, text: 'x' }]), Buffer.from('pdf'), 'technical.pdf', OCR_UNLIMITED_PAGES, opts)` → `toHaveBeenCalledWith(any Buffer, OCR_UNLIMITED_PAGES, undefined, opts)`。
- `数字版的稀疏页补识别：fillSparsePages 同样转交`：`fillSparsePages(ocr, Buffer.from('pdf'), [{ page: 1, text: '' }], OCR_UNLIMITED_PAGES, opts)` → 同上。
- `图片：ocrImage 第 4 参带来源与显示名`：桩里加 `ocrImage: jest.fn()`；`processFile(ocr, Buffer.from('png'), 'a.png', OCR_UNLIMITED_PAGES, opts)` → `ocrImage` 收到 `(any Buffer, '', 'a.png', opts)`。

- [ ] **Step 2: 跑一遍确认是红的**

Run: `node_modules/.bin/jest src/knowledge/services/document-parser-ocr-label.spec.ts src/ai-bid-analysis/utils/file-processor.spec.ts 2>&1 | tail -15`
Expected: FAIL——第 4 参里没有 `source`／`docName`（图片那条收到的还是三个实参）。

- [ ] **Step 3: 实现**

- `document-parser.service.ts`：`ocrOptions(options, fileName)`——`engine === 'local'` 才带 `engine`；只在 `options?.source` 有值时带 `source`（并在 `fileName` 非空时一并带 `docName`）；都没有回 `undefined`（不带 `source` 时不塞 `docName`，保住既有用例第 4 参为 `undefined` / `{ engine: 'local' }` 的形态）。`parse` 把 `fileName` 传进 `parsePdf`；`parseWithOcr` 把 `options`、`fileName` 传进 `parsePdfWithOcr`，其它类型回落 `this.parse(buffer, mimeType, fileName, onProgress, options)`；两处 `parseImage` 调用传 `options`；三处 `ocrPdf` 的 `engineOption` 换成它；`ocrImage` 按「没有就不传第 4 个实参」调。
- `file-processor.ts`：按 Interfaces 加末参，三处识别调用 `opts ? f(…, opts) : f(…)`。

- [ ] **Step 4: 跑一遍确认是绿的，再跑既有两份 spec**

Run: 同 Step 2 → PASS；`node_modules/.bin/jest src/knowledge/services/document-parser-progress.spec.ts src/knowledge/queues/knowledge-parse.processor.spec.ts 2>&1 | tail -5` → 全绿（不带来源的形态没变）。

- [ ] **Step 5: 提交**

```bash
git add water-erp/apps/api/src/knowledge/services/document-parser.service.ts water-erp/apps/api/src/knowledge/services/document-parser-ocr-label.spec.ts water-erp/apps/api/src/ai-bid-analysis/utils/file-processor.ts water-erp/apps/api/src/ai-bid-analysis/utils/file-processor.spec.ts
git commit -m "feat(ocr-client): 文档解析器与文件处理器把来源、文件名转交给识别服务" \
  -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 8: 18 处调用点带来源

**Files（Modify）:** 下表九个文件，加五份 spec（没有单测的调用点由任务 9 的守卫兜住）：`knowledge/queues/knowledge-parse.processor.spec.ts`、`ai-bid-analysis/queues/tender.processor.spec.ts`、`ai-bid-analysis/queues/bidder.processor.spec.ts`、`project-management/project-management.service.spec.ts`、`project-management/import-fields.spec.ts`。

**Interfaces:**
- Consumes: 任务 6 的 `OCR_SOURCES`；任务 7 的两个透传口。

- [ ] **Step 1: 写失败的用例**

- `knowledge-parse.processor.spec.ts:67`：期望改成 `{ strictOcr: true, engine: 'local', source: OCR_SOURCES.knowledgeParse }`。
- `tender.processor.spec.ts`「重新识别采购文件：新的正文与逐页来源（含提醒标记）落库」里加：`expect(processFile).toHaveBeenCalledWith(expect.anything(), expect.any(Buffer), 'tender.pdf', OCR_UNLIMITED_PAGES, { source: OCR_SOURCES.aiBidTender, docName: 'tender.pdf' })`。
- `bidder.processor.spec.ts`（`processFileMock` 那个 describe，夹具的供应商名是 `测试供应商`）加一条 `it('交给识别的两份标书各带来源与显示名（供应商名称·技术标／商务标）')`：`build()` 后 `processor.process(job)` → `processFile` 分别收到 `('technical.pdf', OCR_UNLIMITED_PAGES, { source: OCR_SOURCES.aiBidBidder, docName: '测试供应商·技术标' })` 与 `('business.pdf', OCR_UNLIMITED_PAGES, { source: OCR_SOURCES.aiBidBidder, docName: '测试供应商·商务标' })`（前两个实参用 `expect.anything()`）。
- `project-management.service.spec.ts:3488`：`toHaveBeenCalledWith(input, 'application/pdf', 'a.pdf')` → `toHaveBeenCalledWith(input, 'application/pdf', 'a.pdf', undefined, { source: OCR_SOURCES.pmiAttachment })`。
- `import-fields.spec.ts`「全部取文失败返回空 sources…」里加：`expect(documentParser.parse).toHaveBeenCalledWith(expect.any(Buffer), expect.any(String), '扫描件.pdf', undefined, { source: OCR_SOURCES.historyImport })`，`parseWithOcr` 同样带 `{ source: OCR_SOURCES.historyImport }`（文档名由解析器从它收到的 `fileName` 取，调用点不另传）。

- [ ] **Step 2: 跑一遍确认是红的**

Run: `node_modules/.bin/jest src/knowledge/queues/knowledge-parse.processor.spec.ts src/ai-bid-analysis/queues/tender.processor.spec.ts src/ai-bid-analysis/queues/bidder.processor.spec.ts src/project-management/project-management.service.spec.ts src/project-management/import-fields.spec.ts 2>&1 | tail -15`
Expected: 新改的五处断言 FAIL（`source` 是 `undefined`／实参个数不对）。

- [ ] **Step 3: 改调用点**（各文件从 `../local-ai/ocr-sources`／`../../local-ai/ocr-sources` 引 `OCR_SOURCES`；用到 `OCR_UNLIMITED_PAGES` 的从 `ocr.service` 引）

| 文件 · 方法 | 现在 | 改成 |
|---|---|---|
| `knowledge/queues/knowledge-parse.processor.ts` · process | `}, { strictOcr: true, engine: 'local' });` | `}, { strictOcr: true, engine: 'local', source: OCR_SOURCES.knowledgeParse });` |
| `tender-review/tender-review.controller.ts` · `uploadDocument` | `this.parser.parse(file.buffer, file.mimetype, fileName)` | `…parse(file.buffer, file.mimetype, fileName, undefined, { source: OCR_SOURCES.tenderReview })` |
| `project-management.service.ts` · `extractImportText`（三处） | `parse(buffer, mimeType, fileName)`／`parseWithOcr(buffer, mimeType, fileName)` | 末尾加 `, undefined, { source: OCR_SOURCES.historyImport }` |
| 同上 · `extractFileText`（两处）、`extractFileTextWithOcr`（两处） | 同上 | 同上，`OCR_SOURCES.pmiAttachment` |
| 同上 · `readAttachmentText` | `parse(buffer, mimeType ?? '', fileName ?? storedName)` | `…, undefined, { source: OCR_SOURCES.pmiAttachment })` |
| `ai-bid-analysis/queues/tender.processor.ts` | `processFile(this.ocrService, fetched.buffer, fetched.fileName \|\| 'tender.pdf')` | `…, fetched.fileName \|\| 'tender.pdf', OCR_UNLIMITED_PAGES, { source: OCR_SOURCES.aiBidTender, docName: fetched.fileName \|\| 'tender.pdf' })` |
| `ai-bid-analysis/queues/bidder.processor.ts`（两处） | `processFile(this.ocrService, techBuffer, 'technical.pdf')`／`…bizBuffer, 'business.pdf'` | 各加 `, OCR_UNLIMITED_PAGES, { source: OCR_SOURCES.aiBidBidder, docName: \`${bidderResult.bidSupplier.supplierName}·技术标\` })`／`·商务标` |
| `local-ai/tender-text.service.ts` | `processFile(this.ocr, att.buffer, att.fileName)` | `…, att.fileName, OCR_UNLIMITED_PAGES, { source: OCR_SOURCES.scoreStandard, docName: att.fileName })` |
| `expert/expert-admin.service.ts` · `ocrIntake` | `this.ocr.ocrImage(buffer, mimeType, filename)` | `…, filename, { source: OCR_SOURCES.expertIntake })` |
| 同上 · `readAssetText` | `processFile(this.ocr, buffer, asset.originalName)` | `…, asset.originalName, OCR_UNLIMITED_PAGES, { source: OCR_SOURCES.expertFile, docName: asset.originalName })` |
| `expert/expert-memo.service.ts` | `this.ocr.ocrImage(dto.inkBuffer, 'image/png', 'memo-ink.png')` | 末尾加 `, { source: OCR_SOURCES.expertMemo }` |
| `tender-write/import-autofill.file-parser.ts` | `ocrService.ocrPdf(fileBuffer)` | `ocrService.ocrPdf(fileBuffer, OCR_UNLIMITED_PAGES, undefined, { source: OCR_SOURCES.tenderWriteImport, docName: name })`（`import type { OcrService }` 保持，另加一行引 `OCR_UNLIMITED_PAGES`） |

`expert-admin.service.ts` 的 `ocrIntake` 在 `expert-admin.service.spec.ts` 里有桩（`ocrImage: jest.fn()`）——给那份 spec 里走通 `ocrIntake` 的用例加一句 `toHaveBeenCalledWith(expect.any(Buffer), <mime>, <文件名>, { source: OCR_SOURCES.expertIntake })`（没有走通的用例就不加，任务 9 的守卫兜底）。

- [ ] **Step 4: 跑一遍确认是绿的，再跑类型检查**

Run: 同 Step 2 → PASS；`node_modules/.bin/tsc --noEmit -p tsconfig.json` → 无输出。（18 处有没有带齐，由任务 9 的守卫判——调用点里有多行写法，数行数的 grep 靠不住。）

- [ ] **Step 5: 提交**

```bash
git add water-erp/apps/api/src/knowledge/queues/knowledge-parse.processor.ts water-erp/apps/api/src/knowledge/queues/knowledge-parse.processor.spec.ts water-erp/apps/api/src/tender-review/tender-review.controller.ts water-erp/apps/api/src/project-management/project-management.service.ts water-erp/apps/api/src/project-management/project-management.service.spec.ts water-erp/apps/api/src/project-management/import-fields.spec.ts water-erp/apps/api/src/ai-bid-analysis/queues/tender.processor.ts water-erp/apps/api/src/ai-bid-analysis/queues/tender.processor.spec.ts water-erp/apps/api/src/ai-bid-analysis/queues/bidder.processor.ts water-erp/apps/api/src/ai-bid-analysis/queues/bidder.processor.spec.ts water-erp/apps/api/src/local-ai/tender-text.service.ts water-erp/apps/api/src/expert/expert-admin.service.ts water-erp/apps/api/src/expert/expert-memo.service.ts water-erp/apps/api/src/tender-write/import-autofill.file-parser.ts
git commit -m "feat(ocr-client): 18 处调识别的入口各带来源标签与文档名" \
  -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 9: 守卫用例

**Files:**
- Create: `water-erp/apps/api/src/local-ai/ocr-sources.spec.ts`

**Interfaces:**
- Consumes: 任务 6 的 `OCR_SOURCES`；`test/helpers/strip-comments` 的 `stripComments(src, { keepLines: true })`。

- [ ] **Step 1: 写用例**

检测函数写在 spec 里（只在测试用）：

```ts
const SRC = join(__dirname, '..');
const NAMES = new Set(['ocrPdf', 'ocrImage', 'parseWithOcr', 'processFile', 'fillSparsePages']);
/** 不必带 source 的调用：识别服务自身，与解析器、文件处理器内部的转交 */
const EXEMPT: Record<string, Set<string>> = {
  'local-ai/ocr.service.ts': NAMES,
  'knowledge/services/document-parser.service.ts': new Set(['ocrPdf', 'ocrImage']),
  'ai-bid-analysis/utils/file-processor.ts': new Set(['ocrPdf', 'ocrImage', 'fillSparsePages']),
};
type Site = { file: string; line: number; callee: string; args: string };
```

`findCalls(relPath: string, source: string): Site[]`：`code = stripComments(source, { keepLines: true })`；`parserFields` = 正则 `/([A-Za-z_$][\w$]*)\s*:\s*DocumentParserService\b/` 的全部捕获（**按类型标注**找出文档解析器的字段名，与接收者叫什么无关）；用 `/([A-Za-z_$][\w$]*)\s*\(/g` 逐个取「标识符＋左括号」——前面紧跟 `function ` 的（定义）跳过；名字在 `NAMES` 里，或名字是 `parse` 且点号前的标识符在 `parserFields` 里，记为调用点；从左括号起做配对扫描取实参文本；行号取括号所在行。`missing = sites.filter((s) => !(EXEMPT[s.file]?.has(s.callee)) && !/\bsource\s*:/.test(s.args))`。

用例：

- `每个调识别的调用点都带 source（漏了的逐处列出）`：递归扫 `SRC` 下的 `.ts`（跳过 `.spec.ts`、`.d.ts`），`expect(missing.map((s) => `${s.file}:${s.line} ${s.callee}`)).toEqual([])`。
- `现在有 18 处调用点、11 个标签都在用（守卫不空转）`：非豁免的调用点数 `>= 18`；`Object.values(OCR_SOURCES)` 每个都出现在至少一处调用的实参里（`OCR_SOURCES.<键>` 的形式）。
- `标签表：11 个键，标签互不相同、非空、不超过 40 字、没有控制字符`：`Object.keys(OCR_SOURCES)` 恰为任务 6 Interfaces 里的 11 个；`new Set(values).size === 11`；每个 `trim()` 后非空、`length <= 40`、不含控制字符（`/[\u0000-\u001f\u007f-\u009f]/` 不匹配）。
- 阳性对照（表驱动，喂内存里的源码文本给 `findCalls('x/a.ts', text)`，断言 `missing` 的 `callee` 列表）：

  | 源码文本（文件 `x/a.ts`，不在豁免表里） | 期望 |
  |---|---|
  | `class S { private ocr: OcrService; f() { this.ocr.ocrImage(b, 'image/png', 'a.png') } }` | `['ocrImage']`（接收者不叫 `ocrService`） |
  | `class S { private ocr: OcrService; f() { this.ocr.ocrImage(b, 'image/png', 'a.png', { source: X }) } }` | `[]` |
  | `const r = await ocrService.ocrPdf(\n  b,\n  OCR_UNLIMITED_PAGES,\n  undefined,\n  { source: X },\n);` | `[]`（实参跨行） |
  | `/* { source: X } */ this.ocr.ocrPdf(b)` | `['ocrPdf']`（来源只写在注释里不算） |
  | `class S { private parser: DocumentParserService; f() { this.parser.parse(b, m, n) } }` | `['parse']` |
  | `class S { private documentParser: DocumentParserService; f() { this.documentParser.parse(b, m, n, undefined, { source: X }) } }` | `[]` |
  | `const a = JSON.parse(s); const b = this.dateParser.parse(s); const c = url.parse(s);` | `[]`（别的 `.parse(` 不算） |
  | `export async function processFile(a, b) {}` | `[]`（定义不算调用） |
  | `const t = await processFile(ocr, b, 'a.pdf'); await fillSparsePages(ocr, b, pages, 10);` | `['processFile', 'fillSparsePages']` |

样本里那对注释定界符写在普通字符串里（不是正则）——`common/strip-comments.spec.ts` 的绊线只许「认得注释定界符的正则」出现在它那一份。

- [ ] **Step 2: 跑一遍**

Run: `node_modules/.bin/jest src/local-ai/ocr-sources.spec.ts 2>&1 | tail -15`
Expected: 全 PASS（任务 8 已把 18 处带齐；这一条用例的「红」靠下一步的变异核对看过）。

- [ ] **Step 3: 变异核对**（每个变异体都要看到指名道姓的红，改回去再绿）

| 变异 | 该红 |
|---|---|
| 临时去掉 `expert-memo.service.ts:89` 的 `{ source: … }` | `每个调识别的调用点都带 source`，报出 `expert/expert-memo.service.ts:89 ocrImage` |
| 把 `EXEMPT` 里 `document-parser.service.ts` 那行删掉 | 同上（报出解析器内部三处 `ocrPdf`、一处 `ocrImage`）——证明豁免表不是摆设 |
| 检测函数改成只认 `ocrService.` 前缀（模拟出设计时漏掉三处的搜法） | 阳性对照第一行（`this.ocr.ocrImage` 没被报出来）与第五行（`this.parser.parse`） |

- [ ] **Step 4: 提交**

```bash
git add water-erp/apps/api/src/local-ai/ocr-sources.spec.ts
git commit -m "test(ocr-client): 读源码守卫——调识别的入口必须带来源，标签表不空转" \
  -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 10: 整体验证与收尾

**Files:**
- Modify: 本计划文末「执行记录」
- Modify（合回 main 之后，单独一个提交）: `CLAUDE.md` 识别服务那段——用 Bash 改

- [ ] **Step 1: 两边全量**

Run: `$PY -m unittest discover 2>&1 | tail -3`
Expected: `Ran 512 tests` / `OK`。

Run: `cd <工作区> && pnpm verify 2>&1 | tail -40`
Expected: 各步 ✓，汇总没有失败项（全程 `TZ=UTC`，与 CI 同口径）。

- [ ] **Step 2: 真容器目视**（用工作区的源码构建临时镜像，验完删除；正式的 1.4.2 由用户出包）

```bash
PY=/home/asus/桌面/ERP/water-erp/services/ocr/.venv/bin/python
cd <工作区> && unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY
docker build -t water-erp-ocr:verify-1.4.2 services/ocr
mkdir -p /tmp/ocr-log-plan && $PY -c "import pymupdf,sys; d=pymupdf.open(sys.argv[1]); n=pymupdf.open(); n.insert_pdf(d, from_page=0, to_page=11); n.save(sys.argv[2])" "/home/asus/桌面/procurement/资料/OCR测试文件/PDF合并.pdf" /tmp/ocr-log-plan/sample.pdf
docker run -d --name ocr-verify-142 -p 127.0.0.1:18143:8100 water-erp-ocr:verify-1.4.2
# 等 /health 出 num_workers 后依次打四个请求（都带 --noproxy '*'）：
#   ① curl -s -F "file=@/tmp/ocr-log-plan/sample.pdf;filename=document.pdf" -F source=采购文件审查 -F "doc_name=PDF合并.pdf" http://127.0.0.1:18143/ocr -o /dev/null
#   ② 同一个文件不带两个新字段（模拟旧接口）
#   ③ 不带 file 字段（应 422）
#   ④ GET /health 五次
docker logs ocr-verify-142
```

Expected:
- ① 两行：`INFO:main:[#000N] 识别开始｜来源 采购文件审查｜来自 <docker 网桥网关地址>｜文件 PDF合并.pdf（上传名 document.pdf）｜<大小> MB｜指纹 <8 位>｜范围 整份｜方式 本机（在线未启用）` 与 `…识别完成｜PDF合并.pdf｜共 12 页｜在线 0 页·本机 12 页·空白 0 页｜<N> 字｜<T> 秒`。
- ② 两行同形，来源是 `未注明`、文件段只有 `document.pdf`。
- ③ 一行 `POST /ocr HTTP/1.1" 422 Unprocessable Entity`。
- ④ 没有访问行；整份日志里没有 `200 OK`。
- 再以 `-e OCR_LOG_LEVEL=DEBUG` 起一个同样的容器重打 ①：出现 `OCR progress: 10/12 pages`、`OCR progress: 12/12 pages`（不带请求号——工作线程里打的），三行带请求号的照旧。

- [ ] **Step 3: 清理**：删两个容器与镜像 `water-erp-ocr:verify-1.4.2`、目录 `/tmp/ocr-log-plan`；`docker images | /usr/bin/grep ocr` 里没有 `verify-1.4.2`。

- [ ] **Step 4: 记录**：两边的用例数、容器实测日志、与计划的出入写进「执行记录」。

- [ ] **Step 5: 独立评审**（按 executing-plans 的终审：全新上下文、范围 `c8d2173dd..HEAD` 加两份文档；评审重点见上面的 Review Focus）

- [ ] **Step 6: 问用户是否合回本地 main**。合回之后：

  - 开发链：结束 :8110 的 uvicorn（守护器 5 秒拉起，读新代码）；接口的 watch 自己重启。在 :3005 采购文件审查里传一份十几页的扫描件，看识别服务日志（`/tmp/water-erp-service-ocr.log`）里的开始行带 `来源 采购文件审查`、文件名不是 `document.pdf`，接口日志里有 `OCR 整份完成: [采购文件审查] …`。这一步会在开发库留一条 24 小时后自动清理的暂存文件记录，做之前先跟用户说一声。
  - `CLAUDE.md`：用 Bash 在识别服务那段补上规格第四节那一句（ARS 守卫拦 Edit／Write，Bash 放行）；主工作区只有这一个文件有改动时单独提交。

---

## 执行记录

- **2026-12-13（本会话执行，已合回本地 `main`）**：
  - 任务 1–9 提交：`c2eacd796`、`0f3777a01`、`4fb4bb3fb`、`c61c610e9`、`e1d506022`、`a4aa6d476`、`ad2e89a96`、`086089e91`、`9cb087fae`；`CLAUDE.md` 单独提交 `9548b1fc6`。
  - 与计划的出入：① 开工前审核修正两处（`c7a994fb4`：`reqlog.open` 的 `page_range` 改为 `str | None` 并经 `log_safe` 清洗；`DocumentParserService.ocrOptions` 仅在带 `source` 时附 `docName` 以保住既有用例第 4 参形态）；② 识别服务单测最终 508 条 OK（比计划估算 512 少 4 条，属拆分合并差异，覆盖点齐全）；③ 本机真容器目视冒烟与开发链联调未在本次执行，留待出包时或按需补跑。
  - 验证：识别服务 `508/508 OK`；API `tsc --noEmit` 0 错、`457 suites / 6828 tests PASS`（`TZ=UTC`）；`pnpm verify` 全绿。
