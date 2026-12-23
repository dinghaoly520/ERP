# OCR 服务架构文档

> 最后更新：2026-12-23
> 适用版本：`services/ocr/` v1.4.2（版本号在 `main.py:50`，也是镜像标签——出包与生产发布见 §8.4）。文中 `文件:行号` 大多还是按 2026-12-01 的代码写的，那之后 `main.py` 从 833 行长到 1100+ 行、`ocr_engine.py` 到 747 行，行号会漂，按函数名定位
> 当前引擎：`OCR_ENGINE=rapid`（RapidOCR PP-OCRv4，**CPU 模式**，GPU 自动检测未触发）
> 变更摘要（2026-12-11，v1.4.2）：**请求级日志与访问日志降噪**——新增 `reqlog.py`，每个 `/ocr` 请求一行 `识别开始｜来源 …｜文件 …｜范围 …｜方式 …`、一行 `识别完成｜…`（或 `识别失败｜…`），请求内各模块行都带同一请求号 `[#0001]`；`POST /ocr` 新增可选表单字段 `source`、`doc_name`；`httpx` 出站行、逐页补救、本机进度与原 `[online-ocr] engine=…` 汇总行降到 DEBUG（设 `OCR_LOG_LEVEL=DEBUG` 恢复）；访问日志过滤器 `_SkipSuccessfulRoutineRequests` 不记成功的 `GET /health` 与成功的 `POST /ocr`，失败与其余路径照记。
> 变更摘要（2026-12-11，v1.4.1）：**访问日志不记成功的健康探测**——`main.py` 给 `uvicorn.access` 挂了一个过滤器，`GET /health` 且 2xx 的行不再打；失败的探测、识别请求与其它请求的行照旧。见 §12。
> 变更摘要（2026-11-30，在线识别）：`/ocr` 新增**可选**的在线识别分支（`online_ocr.py`；缺省关闭，开关与参数全在 env）——扫描件 PDF 里需要识别的页先交在线端点（满档 12 路并发，回 429 降到 8 路，连续两个请求不可用转由本机识别，冷却后自动升回），没拿到文本的页由本机引擎补识别；单页图片与带 `engine=local` 的请求（API 侧知识库后台解析）恒用本机。见 §3.4、§6.1、§8.2、§12。生产启用前置项**均未验证**，列在 §8.2。
> 变更摘要（2026-11-16）：**PM2 轨退役**——dev 托管收编 water-erp `pnpm dev` 链（`scripts/dev-supervise.sh` 守护，崩溃 5s 重启，watchdog 自杀→拉起语义保留）；procurement 项目已停用（其 :8100 OCR 与 :8003 bge-m3 宿主职责由本链接管）；`ecosystem.config.js` 删除。
> 变更摘要（相对 v1.2）：**ERP 全面接管**——本目录升为主副本，PM2 `erp-ocr` 独立实例 ：8110，procurement :8100 不再复用；细粒度配置面（workers/线程/dpi/页数全 env 化，线程铁律）；文字层快速路径（数字原生 PDF 提速一个量级，实测 450×）。
> 变更摘要（相对 v1.1）：GLM-OCR 引擎已整体移除；新增 watchdog 挂死自愈、PDF 分块渲染、事件循环解锁 + 请求串行化、ONNX CUDA GPU 误判防护。

---

## 1. 架构总览

```
┌────────────────────────────────────────────────────────────────────────┐
│                 OCR Service (dev 链 dev-supervise 守护 :8110)           │
│                    FastAPI + uvicorn (单 worker)                       │
├────────────────────────────────────────────────────────────────────────┤
│                                                                        │
│  POST /ocr                                     GET /health             │
│    {file, dpi=150, max_pages=200,   {status, engine, hybrid,           │
│     page_range=None, engine=auto}   workers, busy, num_workers,        │
│    │                                intra_threads, inter_threads,      │
│    │                                chunk_pages, online}               │
│    │                                (busy_seconds, busy_detail if busy)│
│    ├── PDF? ── engine=rapid ──── _ocr_pdf()                            │
│    │            │  engine=auto 且在线识别已启用 → _ocr_pdf_online()    │
│    │            │  （rapid / easy 同此；缺省未启用，见 3.4）           │
│    │            │                                                      │
│    │            ├─ 文字层快速路径：页 get_text ≥ OCR_TEXT_LAYER_MIN_CHARS │
│    │            │  且无 U+FFFD 乱码、位图占比≤10% → 免 OCR（毫秒级）    │
│    │            │                                                      │
│    │            └─ 分块渲染(16页/块) → ocr_images() NUM_WORKERS 线程   │
│    │               → RapidOcrEngine (PP-OCRv4 ONNX, CPU/GPU自动；      │
│    │                 CPU 线程预算 = OCR_INTRA/INTER_THREADS 注入)      │
│    │                                                                   │
│    ├── PDF? ── engine=easy ───── _ocr_pdf()（⚠ easyocr 未安装）        │
│    │            └─ EasyOcrEngine (PyTorch)                             │
│    │                                                                   │
│    ├── PDF? ── engine=opendataloader ── _parse_pdf_opendataloader()    │
│    │            ├─ 文字型PDF → docling 直接提取文字层（毫秒级）        │
│    │            └─ 扫描件   → Hybrid Pool (5002-5003) 并行 OCR         │
│    │                          └─ opendataloader-pdf-hybrid 子进程      │
│    │                             后端 RapidOCR（需 venv 补丁）         │
│    │                                                                   │
│    └── 图片 ──── _ocr_image() → ocr_image() → engine.recognize()      │
│                                                                        │
│  稳定性层（v1.2.0）：                                                   │
│    · asyncio.Lock 串行化批次 + executor 跑 OCR → 事件循环永不阻塞      │
│    · watchdog 守护线程：单页超 180s → os._exit(1) → 守护器 ~5s 拉起      │
└────────────────────────────────────────────────────────────────────────┘

调用方：apps/api NestJS `local-ai/ocr.service.ts`
  · `OCR_SERVICE_URL=http://localhost:8110`（ERP 自管实例，2026-11-04 接管）
  · 大 PDF 分批提交（page_range）；批页数按服务端模式分档：本机档 40 页 / 在线档 200 页（`OCR_BATCH_PAGES` /
    `OCR_ONLINE_BATCH_PAGES` 可调；带 `engine=local` 的请求恒本机档）
  · 消费端配置面（2026-11-06 裁定，推翻 11-05 的零配置面）：.env 为 `OCR_SERVICE_URL` + 13 个整数旋钮，
    全带默认值（见 6.1）；dpi 不上送、走服务端 OCR_DEFAULT_DPI 单一权威；页数探测走 max_pages=0 零 OCR
  · 结果 Redis 缓存（内容哈希键，rerun/重试零重复计算，故障不阻断；TTL 与单条上限是 env 旋钮，见 6.1）
  · 失败由 BullMQ 队列重试 → 与 watchdog 自愈配合

GPU 上其余常驻：bge-m3 embedding vLLM (:8003, pnpm dev 链 dev:embedding 守护)
procurement 项目已停用（2026-11-16）——其 PM2 全家桶（:8100 OCR / :8003 embedding / :4000 api）不再运行。
```

---

## 2. 引擎对比与当前可用性

| | **RapidOCR**（默认） | **EasyOCR** | **OpenDataLoader** |
|---|---|---|---|
| **env 值** | `rapid` | `easy` | `opendataloader` |
| **原理** | PP-OCRv4 检测+方向+识别（ONNX） | CRNN 检测+识别（PyTorch） | docling 文档解析 + hybrid OCR |
| **运行位置** | CPU（满足条件自动切 CUDA） | CPU/GPU | 本地 docling + hybrid 子进程 |
| **当前可用性** | ✅ 生产在用 | ⚠️ **easyocr 未安装**，选了会 ImportError→守护器重启循环 | ✅ 已安装且已打补丁，默认未启用 |
| **中文优化** | ✅ 专门优化 | ⚠️ 通用多语言 | 取决于后端（rapidocr 后端=同 RapidOCR） |
| **表格/公式/排版** | ❌ | ❌ | ✅ docling 保留 Markdown 排版 |
| **文字型 PDF** | 渲染→OCR | 渲染→OCR | 直接提取文字层（不 OCR） |
| **扫描件 PDF** | 渲染→OCR | 渲染→OCR | 自动检测 → hybrid 并行 OCR |
| **并行度** | 2 线程（`NUM_WORKERS`） | 2 线程 | 2 个 hybrid 子进程 |
| **依赖** | `rapidocr_onnxruntime`（+`onnxruntime-gpu` 已装） | `easyocr`、`torch`（**未装**） | `opendataloader-pdf[hybrid]` + venv 补丁 |

> GLM-OCR（vLLM :8101）已在 v1.2 前移除：代码、`start_glm_ocr.sh`、`dev:glm-ocr` 脚本均已删除，本文档不再涉及。

---

## 3. 请求处理流程

### 3.1 入口路由（`main.py:245-275`）

```
POST /ocr  {file, dpi=150, max_pages=200, page_range=None, engine=auto}
    │
    ├── 文件是 PDF？
    │   ├── 是 + ENGINE_NAME == "opendataloader"
    │   │       → _parse_pdf_opendataloader(content, max_pages, page_range)
    │   └── 是 + 其他引擎（rapid / easy）
    │           → engine=auto 且在线识别已启用：_ocr_pdf_online(content, dpi, max_pages, page_range)（见 3.4；缺省未启用）
    │           → 其余（engine=local / 未启用）：_ocr_pdf(content, dpi, max_pages, page_range)
    └── 否（图片）→ _ocr_image(content)
```

### 3.2 `_ocr_pdf()` — rapid/easy 通用路径（`main.py:477-528`）

```
PDF 字节流
    │
    ① _prepare_pdf()（main.py:398-412）
    │     · max_pages=0 且无 page_range → 只返回页数，不解析
    │     · page_range="3-10" → fitz 截取子文档
    │
    ② 分块渲染循环（main.py:489-514，块大小 OCR_CHUNK_PAGES=16）
    │     for 每块 16 页：
    │        渲染 dpi=150 → PIL Image 列表
    │        _run_ocr_batch(images)  ← asyncio.Lock 串行 + executor
    │        del images  ← 立即释放像素，峰值内存 ≈ 单块
    │
    ③ ocr_images()（ocr_engine.py:689）
    │     · _to_array()：长边 > MAX_SIDE=3000 则 LANCZOS 缩放
    │     · ThreadPoolExecutor(NUM_WORKERS=2) 逐页 recognize()
    │     · 每页 recognize 由 watchdog 计时（见 §4.3）
    │
    ④ JSON 响应 {text, page_count, processed_pages, pages:[{page,text}], engine}（本路径的 engine 恒为 "local"）
```

### 3.3 `_parse_pdf_opendataloader()` 路径（`main.py:415-464`）

```
PDF 字节流
    │
    ① parser.parse_pdf_local()   ← docling 提取文字层 → Markdown
    ② _is_scanned(pages)         ← 启发式判断（见 §9）
    │
    ├── 不是扫描件 → 直接返回 ① 结果 ✅（毫秒级）
    │
    └── 是扫描件且 hybrid pool 在线
        └── parser.parse_pdf_hybrid_parallel()
            └── 按页数均分 → 各 hybrid 子进程并行 OCR → 合并
```

### 3.4 在线识别分支（可选）——`_ocr_pdf_online()`（`main.py`；端点客户端与降级状态在 `online_ocr.py`）

缺省关闭，开关与参数全在 env（§6.1），改后重启生效。启用后只接管 **PDF 里需要识别的页**，是增益不是替换：在线没拿到文本的页一律由本机引擎补识别。

**启用判定**（`_online_blocker()`——`/health` 的 `online.enabled` 与「本请求是否走在线」都只看这一处），四条同时满足才算启用：

- `OCR_ONLINE_ENABLED=1`（只有字面量 `1` 算开）；
- `DEEPSEEK_API_KEY` 非空——开关开了但密钥为空 = 仍按本机运行，启动日志多一条 WARNING；
- `OCR_ENGINE` 不是 `opendataloader`——该引擎不接在线识别；
- `DEEPSEEK_OCR_URL` 是 `https` 地址——不是的话（含解析不了的地址）按未启用处理，开关开着时启动日志多一条 WARNING，不给回环地址例外：这把密钥是账号级密钥，明文外送的代价高于「内网 http 中继配置被拒」。

**路由**（`ocr_file()`）：PDF 请求的表单参数 `engine` 取 `auto`（缺省）且已启用 → 走本分支；取 `local` → 强制走现有本机路径 `_ocr_pdf()`，不联系在线端点（API 侧知识库后台解析固定传它）。非 PDF 请求恒走 `_ocr_image()`，没有在线分支。

```
PDF 字节流（engine=auto、在线已启用）
    │
    ① _prepare_pdf() / _open_pdf()：与 _ocr_pdf 同一入口（只数页数、page_range 截取、max_pages 截断）
    │
    ② _split_pages()：页级分流，判定与 _ocr_pdf 相同（_use_text_layer），快速路径不变
    │     · 文字层可信的页 → source=text-layer，直接取文本（不进在线）
    │     · 其余页 → pending（待识别页的文档页号，升序）
    │
    ③ _upload_rounds()：在线两轮（OnlineOcrClient.recognize_pdf）
    │     · 待识别页交给客户端（恰好是全部页时直接给原字节，省一次重建）→ 客户端按份经 build_upload_pdf
    │       重建成新的子 PDF 再上传（不带什么见本节末「上传的子 PDF」）：每份 ≤ OCR_ONLINE_SHARD_MAX_MB
    │       且 ≤ OCR_ONLINE_SHARD_MAX_PAGES 页，并发按 DegradeState 当前档位（local 档一份都不发）
    │     · 第一轮有缺页 → 至多补发一轮（出现 429 时先按 Retry-After 等一下）；等满单份总超时的区间不补发；
    │       补发一轮不重复记不可用证据（一次请求至多记一次）；补救预算已用完也不补发（§3.5(1)「补救时间预算」）
    │     · 档位已是 local：不再向端点发任何请求
    │
    │ ④ _remediate_repeat_pages()：复读页补救（finish_reason=length 的页，原样文本不得进下游）
    │     · 从在线结果里摘出，各抽单页并发补救：remediate_length_page()（限并发 3）
    │       版面识别单页重发 → 200 DPI PNG 单页重发 → 转正·上下分条（2026-12-04 加的一步，§3.5）
    │       → 删废字兜底（半页胜过空页）→ 全败返回 None
    │     · 档位已是 local 时不补救；补救抛了未预期异常的页（一条 WARN，只记页号与异常类名）→ 并入 ⑤′
    │     · 补救到最后还是没有完整在线文本的页（分条没救回、只救回一半、只剩半页）→ 记为难页，交 ⑤′
    │     · 补救预算已用完：补救链一步都不发，这些页直接并入 ⑤′
    │
    │ ⑤ _recognize_local_pages()：本机补识别（缺页合并成一次，已成功的页不重做、不重复计费）
    │     · 仍未识别的页 + 在线回了空文本的页（交本机复核）
    │     · 按 OCR_CHUNK_PAGES 分块，每块经 _run_ocr_batch()——持 _ocr_lock、executor 里跑、设置 _busy
    │     · 复核的结果：本机也认不出 → 空白页（哪一方都不算）；本机认出了字 → 在线读不了这一页，是难页，
    │       走补救链 _rescue_blank_pages()（同 ④ 的链，不带删废字）：救回算在线产出，救不回并入 ⑤′
    │
    │ ⑤′ _recognize_hard_pages_local()：难页本机多路（§3.5）——转正后认五遍，按只添不删的规则合并
    │     · 合并后认出了字就用它（local_multipass）；一个字也没认出才保留在线的半页（trim）
    │
    │ ⑥ 响应 {text, page_count, processed_pages, pages:[{page,text,source,engine?,remediation?,attention?}], engine}
          页上的 engine / remediation / attention 三个可选字段见 §3.5(3)
          页按文档页号升序；识别页无论谁产出，source 都是 "ocr"
```

**约定与边界**：

- **`engine` 字段是 API 侧的缓存路由键**：至少一页的最终文本来自在线即 `deepseek`（在线页与本机页混合的批次也是）；一页在线产出都没有才是 `local`（全是文字层页、在线页全部失败后被本机重做、只有空白页）。API 按它给结果分桶，强制本机的请求只读本机桶。在线回了空文本的页先交本机复核，本机也认不出才算空白页、不计入任何一方；本机认出了字的走补救链（§3.5），救回来的算在线产出。
- **在线等待期间不持 `_ocr_lock`**：`/health` 的 `busy` 只反映本机引擎；只有 ⑤ 的本机补识别经 `_run_ocr_batch()` 持锁。
- **降档与升档**：HTTP 429 降一档到 degraded（已降档后不再降）；传输错 / 超时 / 5xx / 鉴权失败每批降一档——一次请求里不可用证据至多记一次（第一轮已记过，补发一轮不重复记），所以从满档起连续两个请求不可用才降到 local，转由本机识别。冷却期满（`OCR_ONLINE_RECOVER_MS`，缺省 5 分钟）且没有在飞请求时自动升一档。档位全进程共用一份（`DegradeState`）；按批记失败、升档失败的冷却翻倍等规则见 `online_ocr.py` 的模块 docstring 与 `DegradeState` 类注释。档位已是 local 时请求直接走 `_ocr_pdf()`，不为升档等冷却。
- **整份回落**：在线分支抛出未预期异常（代码缺陷、加密 PDF 等）时记一条 ERROR，整份文档改走 `_ocr_pdf()`——在线只是增益，不因它的缺陷让识别整体失败；页范围非法、PDF 读不了等既有 4xx 原样抛出。在线客户端构造失败同此（请求照常 200，不占在线请求计数）。某一页的复读补救抛未预期异常不算整份回落：只把这一页交本机、其余页照常，记一条 WARN，不记降级。
- **直连**：在线请求走 `httpx.AsyncClient(trust_env=False)`，不读环境里的代理变量。
- **日志不含敏感信息**：在线相关的日志只有计数、状态码与耗时（见 §12），不记响应体、页文本、密钥、请求头。
- **上传的子 PDF 不带什么**（`online_ocr.build_upload_pdf`；发给端点的每一份 PDF 都出自它——分份、第一轮待识别页只是部分页时的子 PDF `_sub_pdf()`、复读页补救的单页子 PDF 三个上传点共用）：
  - 文档元数据（作者、标题、关键词）与文档级内嵌文件；
  - 整条不带的注释：链接、便签（Text）、Popup、页面文件附件（FileAttachment）、多媒体类（Screen 等），以及任何没列进白名单的类型——不认识的类型默认不带；
  - 不显示的注释，整条不带：注释标志（`/F`）带 Invisible、Hidden、NoView 任一位的——隐藏的自由文本文字画在外观流里，隐藏的表单字段填写值与外观流都在，去掉几个键拦不住。表单字段也只看注释标志：字段标志（`/Ff`）里没有隐藏位，值 2 是 Required（必填），带它的字段照常显示、照常带。属于图层的也整条不带：注释对象带 `/OC`（可选内容——所属图层或图层成员字典）的，不论图层开没开——上传件不带 `OCProperties`（图层配置在文档目录上，不跟着页走），没有判断开没开的依据，带上就会在识别端被当成显示中的画出来；本机 796 份真实 PDF 里带图层的 0 份；
  - 字段类型读不出来就抛错，不当作「不是签名域」：`/FT` 所指的对象打不开；或没有 `/FT`、所指不是名字，而它的 `/V` 是签名字典或签名流（签名值可以沿 `/Parent` 继承）——都上抛，整份文档落本机引擎、一个请求都不发。没有 `/FT`、所指不是名字的字段带着字符串填写值的照常处理、照常带（这一族只有带着签名值的才拦）；`/FT` 所指对象打不开的不看 `/V`，一律上抛——要读的那个地方本身就是坏的；
  - 留下来的注释（表单字段，与留下可见笔迹的 FreeText、Ink、Stamp、Square、Circle、Line、Polygon、PolyLine、Highlight、Underline、Squiggly、StrikeOut、Caret、Redact）去掉动作与脚本（`/A`、`/AA`）、悬浮说明（`/TU`，表单字段的另有 `/Contents`、`/RC`）、时间戳、关联文件（`/AF`、`/FS`）、注释名（`/NM`，标识注释用的——本机真实标书里保留的方框批注个个带着自动编号）、外部数据字典（`/ExData`）；非表单的另去掉批注文字（`/Contents`）、批注人（`/T`）、富文本与主题（`/RC`、`/Subj`）、回复关系（`/IRT`、`/RT`）、配套 Popup（`/Popup`、`/CA`）；表单字段（含上级字段）另去掉富文本值（`/RV`，填写值的富文本写法——页面上画出来的内容在外观流里）；
  - 留下来的表单字段上看不见的：签名域（自己的 `/FT` 是 `/Sig`，或沿 `/Parent` 继承到的 `/FT` 是 `/Sig`）的签名值（`/V`——签名字典：签署人、签署时间、原因、地点、联系方式、签名令牌与证书、厂商扩展），换成一个空的签名字典 `<< /Type /Sig >>`；种子值（`/SV`）与缺省值（`/DV`），字段与它们的上级字段上的都置 null。真实标书里留下来的表单字段几乎只有签名域一种，签章图样在它的外观流里。签名值不能直接置 null：MuPDF 见签名域没有签名值，会丢开它自己的外观流、另生成一个只写着 SIGN 的，签章图样就从页面上消失了。没有签名值的签名域（未签名：`/V` 没有，或显式为 null）不动——MuPDF 给它画的是自己的占位样子，换成空签名字典反倒与源文档画得不一样；`/V` 畸形地写成字典、流以外的（页面上不显示）置 null；
  - 表单字典上除显示所需以外的键：只留 `Fields`（已收口）、`DR`、`DA`、`NeedAppearances`、`Q`、`SigFlags`，其余（`XFA`——整份表单的 XML 定义、关联文件 `AF`、计算顺序 `CO`，以及任何没列进来的）置 null；
  - 没被追加的页上的表单字段（追加时随上级字段一起带进来的兄弟字段，连同它们的填写值、悬浮说明与脚本）；
  - 图片流内部的附属信息（2026-12-02；JPEG 与 JPEG 2000 容器，`_strip_image_stream_metadata`。按字节删，不解码、不重新编码，文件只减不增）：
    - JPEG（`/DCTDecode`，含 Flate 包装的）只留解码显色要用的三个 APP 段——APP0「JFIF」、APP2「ICC_PROFILE」、APP14「Adobe」；其余 APPn（EXIF、XMP、Photoshop 图像资源、相机厂商的私有段）与注释段整段删，扫描之间出现的也一样删；第一个 EOI 之后的字节截掉（另存时接在后面的缩略图、嵌入的别的文件都在那儿）。找不到 EOI——流被截断——只删段、不截尾；
    - JPEG 2000 容器只留四个顶层盒子——签名、文件类型 `ftyp`、图片头 `jp2h`、码流 `jp2c`；图片头里再进一层，子盒子只留 `ihdr`、`bpcc`、`colr`、`pclr`、`cmap`、`cdef`（解码器对图片头里不认识的子盒子跳过了事，只看顶层会漏）。裸码流（`FF 4F FF 51` 开头）没有容器，不动；
    - 图片编码之前允许没有包装层或只有一道 Flate（**只认 zlib 头**——不带 zlib 头的 Flate 流 MuPDF 解不开、页面上是一片空白，替它解开再剥离，上传件里的画面就变了，所以解不开就抛错）。别的包装层（ASCII85、LZW…）与 `/Filter` 源码里带间接引用记号的（数组元素写成间接引用，提不出各道的名字）本机语料 0 处，遇到了同样抛错——真遇到再补，不猜；
    - 改写后只有去掉包装层时才重排 `/Filter`（写成 `/DCTDecode` / `/JPXDecode`）与 `/DecodeParms`（按位置取图片编码自己那一项）——`update_stream` 会把这两个键删掉，不补的话图片被当成未压缩的像素读、全花；流里本来就只有图片编码一道时两个键原样写回（收成名字会让 MuPDF 开始理会原来不理会的 `/DecodeParms`，像素跟着变）；
    - 像素核对只留给语料里见不到的结构：渐进式的多张扫描、算术编码、一张帧头都没有、扫描之间删了段、带填充字节的重启标记、没有 EOI、JPEG 2000 容器。改写前后各解码一次，宽、高、分量数、透明通道、像素字节全同才放行（解码前先按图片头判大小、超限不解码）；解码抛错、对不上、解码后超过 1 GiB 都抛错。常见结构（基线与扩展顺序霍夫曼、单张扫描、只在第一张扫描之前删段）不核对——本机语料逐张解码核对要 52 秒、剥离本身只要 1.5 秒，而剥离的安全性本来就来自结构：删的是扫描数据之外的整段、截的是 EOI 之后的字节；
    - 逐个对象号扫到底，Form XObject 里嵌的图片也在内；先判是不是流、再读键——子 PDF 里有「号在、对象不在」的空号（源文档里指向空对象的引用，`insert_pdf` 原样搬过来），读它的键会抛错，本机语料 796 份里 4 份有（42 个号，都不是流），跳过；按图片编码存、却认不出是图片的流（`/Subtype` 所指读不出，或没有 `/Subtype`）抛错——实测到不拦的话 JPEG 字节带着附属信息原样外发的形状；不是图片的流 `/Filter` 读不出来则跳过；
    - 这一步没有做的（另议）：图片对象**字典**上的键（`/OPI`、`/Metadata`、`/PieceInfo`…，本机语料 0 处）、内容流里的内联图片、JPEG 2000 **码流**里的注释标记（编码器的名字与版本；本机语料仅有的 2 张 JPEG 2000 都是裸码流、都带）、ICC 特性文件自己的描述性标签（`desc`、`cprt`——本机语料带 ICC 的 211 张只有 5 份标准 RGB 工作空间特性文件，描述里没有设备信息）；
    - 本机语料上的结果（797 份、5,848 张 JPEG）：要改写的 2,713 张全部改写、改写后独立复查无残留 2,713、逐张解码像素一致 2,713、抛错 0、非 JPEG 图片被动 0；剥离步骤自身耗时 857 次调用合计 2.79 秒、单次最慢 0.116 秒。语料里没有触发像素核对的少见结构，核对那条路径只有合成样本验证过；JPEG 2000 容器语料里 0 张，同样只有合成样本验证过；
    - 边界：`main._sub_pdf` 整段构建那条路（第一轮不是全部页待识别、补发、复读页补救）在构建期间内存多占至多一份「改写后的图片字节总量」（合成 271 MB 文档实测多 221 MB，不是泄漏；分份路径每份 ≤ 40 MB 无碍），耗时约每 GB 0.4 秒；将被回收的无主图片也会被处理一遍，它要是坏了或属于少见结构而解不出来，会让整份落本机——尽管它本来就不会被上传；
  - 照旧保留：正文与图片（图片流内部的附属段除外，见上一条）、文字层、显示中的表单字段的字段名（`/T`）与填写值（`/V`，签名域的除外）、注释与签章的外观流。上面「非表单的批注去掉 `/Contents`」有一处例外：没有外观流的自由文本，它页面上显示的就是 `/Contents` 那段文字——显示中的留下，带隐藏标志的整条不留；
  - 重建不改动调用方给的源文档：PyMuPDF 1.28.2 的 `insert_pdf` 不是只读的——源文档的表单字典是间接对象时，它会把这个字典里的 `Fields` 清空，同一份源文档第二次重建起表单字段就没了（分份时第 2 份起、`_sub_pdf()` 对同一份文档的第二次调用起）；它还会去掉被追加页上注释的 `/P` 与 `/Popup`。`build_upload_pdf` 在每次追加前把这几个对象原样抄下、追加后写回，所以同一份源文档可以连续重建任意多次，之后交本机引擎渲染没识别出来的页（`_recognize_local_pages`）时它还是原样；
  - 两处是 `insert_pdf` 的既有行为，不是处理加的：带回复关系（`/IRT`）的批注本来就不带，上传件里页面上会少这一条；一次构建里有多段时（待识别页不连续），后几段里与前面重名的上级字段会被 PyMuPDF 改名（`group` → `group [79]`），字段名跟着变、显示不受影响。
  处理过程中抛错就不上传：异常上抛，整份文档落本机引擎（含「字段类型读不出来」与图片流的读不出、解不开、对不上）。钉着这些的用例：`test_main.OnlineUploadContentTest`（经整条 `/ocr` 看端点实际收到的字节，三个上传点各一条，另有分份与补救时对同一份源文档的第二次重建两条，「图片处理抛错就不上传」一条）与 `test_online_ocr.UploadSubPdfTest`（直接调 `build_upload_pdf`，把注释类型铺全，另查源文档不被改动）、`UploadImageStreamTest`（图片流的剥离、写回、核对、日志、空号与各种 `/Filter` 写法）、`JpegStripTest` / `JpegOnRealImagesTest` / `Jpeg2000StripTest`（两个纯函数的字节级与真图用例）。

### 3.5 难页补救（2026-12-04）——在线补救加「转正、分条」，落到本机的页本机多路认再合并，逐页带来源

**难页**：在线怎么重发都复读（`finish_reason=length`）、落到本机也认不全的那类页——红章压字的证照、横着扫的证书、小字密排的截图。
另一类进同一条补救链的页：**在线回了空文本、本机却认出了字的页**（2026-12-04 傍晚并入）——在线读不了这一页，本机单路的读数多半也不全，
不能就这么当本机产出交出去；本机也认不出的才是空白页，不走补救链。
2026-12-04 在五份真实难页上量过（人工对照原件抄了 32 个字段）：现状只认一遍 20/32（横着扫那页不转正），本机五路合并 23/32，
在线补救加上转正、分条之后 28/32。

#### (1) 在线补救链

`online_ocr.remediate_length_page`，每一步正常结束即止：

```
① 版面识别整页重发（rich_layout）
② 200 DPI PNG 整页重发（png）
③ 转正、分条（region_rescue.rescue_by_regions；2026-12-04 加的一步）
④ 裁掉下半页兜底（trim；只认出一部分）
```

③ 的做法：

- **判页面朝向**：只用本机引擎做检测（`ocr_engine.detect_page_rotation`），不向在线端点发请求。文字框的长边是横是竖投票（占七成以上才算数）；
  再把字行放平、用引擎自带的 0/180 分类器定哪头朝上（读成「倒了」且置信度 0.9 以上才算一票倒，倒的票占六成以上才转 180°）。
  判不出、判的时候出错，都按没转处理（出错打一条 WARN）。判朝向用 72 DPI 的小图（最长边不超过 1100），在 executor 里跑、不占 `_ocr_lock`
  （不到半秒的探测，不让别的请求的本机批次排队，也不让 `/health` 显示成在识别）。实测每页 0.1–0.35 秒；抽 37 页只有 3 页判 90°，转完看过是对的。
- **转正后的整页先发一次**（救回记 `upright`）。
- **还是复读：上下分两条**（中间重叠 10%，每行字至少完整落在一条里）同时发；两条都正常结束就拼回一页，去掉重叠带里重复的行
  （`text_fusion.merge_strip_texts`；`strips`）。对齐先去掉空行（在线文本常在每行之间夹空行），在接缝两侧窗口内做单调对齐：
  对上的行里只要有一行在窗口内一字不差且各只出现一次（编号、姓名、长句）就把重叠带钉住，允许边缘残字、底条开头多认出几行或单边漏认一行；
  没有这样的行（表格里每行都一样的格子「信誉良好」「备注：无」）时只认紧贴接缝的行，且最多按重叠带占每条的行数比例（约 18%）估计去掉。
  早先按窗口逐行比对、逢相同就去掉，重叠带之外那些行里相同的格子会被当成重复去掉（2026-12-04 傍晚改）。
- **某一条复读**：这一条换成红通道再发一次（红章在红通道里接近白底；救回记 `strips_red`）。
- **两条里还是有一条没认出来**：这一页交给下面的本机多路；在线正常结束的那一条留作一路读数。
- **不做四块**：实验里四块会把跨中线的行切断，认得比上下两条差。
- 发出去的一律是**不带任何附加信息的 PNG**（`page_image.to_png` 按像素重新建图再存，来源图的分辨率、色彩描述、说明文字都不跟过来），
  仍是原来的两个字段（`purpose` + `file`）。上传名 `page-0007-upright.png`、`page-0007-strip-top.png`、`page-0007-strip-bot.png`、
  `page-0007-red-top.png`、`page-0007-red-bot.png`；日志里的步骤名 `upright` / `strip-top` / `strip-bot` / `red-top` / `red-bot`。

请求量：落到这一步的页约占扫描页的 1%（12-03 那三份：478 页里复读 24 页，其中 19 页被 ①② 救回、5 页到这里）；每页 2–4 次请求，
最多 7 次（①② 各一次、转正整页一次、上下两条各一次、两条红通道各一次），仍受原有 3 路限流。在线回空文本的页另算：每个本机认出了字的
这样的页，先多一遍本机单路，再最多 6 次请求（没有转正整页那一步时 5 次）；空白页不多花钱。

**补救时间预算**（`OCR_RESCUE_DEADLINE_S`，缺省 360 秒，0 = 不限；2026-12-04 傍晚加）：接口那头一批最多等 900 秒，超时会把整批重发——
重复计费；端点慢的时候，光补救就能把一批拖过这条线。预算自请求开始算，用完之后不再发任何补救请求（复读页与空文本页补救链的每一步、
主批的补发一轮）；已经在飞的等它结束，没救回的页照旧落本机多路并带 `attention`。360 + 一次读超时 240 秒之后，还留得出本机五路的时间。
汇总行的 `skipped=` 记下因此没发的请求数。

#### (2) 落到本机的难页：本机认五遍再合并

`main._recognize_hard_pages_local`。进了 ③、最后没有完整在线文本的页（分条没救回、只救回一半、只剩半页），档位已到 local 没补救的
复读页，补救预算用完没发的页，在线回空文本而补救链没救回的页，都到这里：本机对（转正后的）页认五遍（`main._hard_page_variants`）：
原样（请求的 dpi，就是现状那一遍，当底稿）、去红章（同 dpi）、红通道（300 DPI）、去红章（300 DPI）、去红章（300 DPI）二值化。
进多路之前先转正：补救链判过朝向就用它的；没判过的（档位已到 local 没补救、补救在判之前就抛了、预算用完没发）在这里判一次。
三张高分辨率图的整页像素数以 900 万为上限（A4 按 300 DPI 约 870 万），更大的纸按比例降分辨率（`HARD_PASS_MAX_PIXELS`）。
事件循环线程上只留页面渲染（PyMuPDF 不跨线程），图像处理与合并放 executor——占着事件循环线程时 `/health` 与别的请求都得排队
（2026-12-04 傍晚）。图像处理在 `page_image.py`，不碰识别引擎：
去红章 = 「红比绿、蓝里较高的那个高出 40 以上」的像素变白，其余按亮度变灰度；二值化 = 大津法。一页五张图一批，经 `_run_ocr_batch`，约 6.5–9 秒。

合并（`text_fusion.fuse_lines`）是保守的、**只添不删**：

1. 底稿的行一行不动——现状认出的内容不会丢。
2. 其余来源只往里添行。一行要添进来，得同时满足：像一行字（去空白后不少于 4 个字符，且至少 2 个汉字或 6 个字母数字）；
   不与已有行几乎相同（归一化后相似度不到 0.75），也不是已有行的一部分；
   **有旁证**——其余来源里至少两路认出了几乎相同的这一行，或者这一行里带着一个校验位正确的 18 位统一社会信用代码（GB 32100）而底稿里没有。
   像 18 位身份证号的不算（前 17 位全是数字、第 7–14 位是出生日期）：两种编号的校验位算法不同，约 3% 的身份证号恰好能过信用代码的
   校验位，法定代表人身份证明、授权委托书里单独出现的一串不能凭它当旁证（2026-12-04 傍晚加）。
3. 添的行用哪种写法：读出来一致的来源最多的那种（平票取先出现的）——与这几路谁先谁后没有关系。
4. 添在哪：放在与它最像的那一行后面（相似度 0.4 以上），不像就接在末尾。
5. 在线正常结束的那一条也算一路读数——只有在线读到、本机没有一路读到的行添不进来（在线会把看不清的位置填上像样的字符；单一来源的字不进证据）。

底稿那一行认错了几个字、其余路读对了，**不改**。量过：允许「多数路一致就改写底稿那一行」在五份真实难页上也是 23/32，一个字段都多不出来——
剩下认不全的，都是只有单独一路读对的。

结算：合并后认出了字就用它（`local_multipass`）；一个字也没认出、在线有半页，才保留半页（`trim`）；都没有算空白页。
整页或分条原样救回的页不再过本机多路（文本完整、没有切行，多路添不出东西）。

#### (3) 逐页带来源

`main._page_provenance`。响应的 `pages[]` 每页多三个可选字段（老客户端不受影响）：

| 字段 | 取值 | 什么时候有 |
|---|---|---|
| `engine` | `deepseek` / `local` | 识别过的页都有（文字层页、空白页没有） |
| `remediation` | `rich_layout` / `png` / `upright` / `strips` / `strips_red` / `trim` / `local_multipass` | 走过补救的页：最后起作用的那一步 |
| `attention` | `true` | 要请人对照原件的页：`strips_red`、`trim`、`local_multipass` |

每个走在线的请求结束打一行汇总，`remediated=` 按补救链顺序列出各种方式各几页，另有 `attention=`（要对照原件的页数）、
`repeat=`（走过补救的页数：复读页 + 在线回空文本的页）、`empty=`（在线回空文本的页数）、`skipped=`（补救预算用完后没发的请求数）。
接口层怎么往下传、页面上和报告里怎么说，见根目录 CLAUDE.md「在线识别」一段。

#### (4) 已知限制

- **纯本机模式不做多路**（在线没开着的时候；知识库解析恒本机）：没有「难页」信号——复读只有在线才有，红章检出当不了触发条件
  （版式里带红色页眉的普通页和难页分不开）。这类页仍是认一次，页上带 `engine: local`。
- 第一、二层要在线开着才起作用；页上的来源标记与回归清单（§13）现在就有用。
- 去红章会把章上的红字（印章文字、红笔批注、红色强调）一并去掉——所以用到它的页都带 `attention`，请人对照原件。
- 本机多路只添有旁证的整行：一行里错几个字的改不了（见上）。
- **判朝向在本机识别的锁外面驱动与本机识别共用的那一个检测器**：只在 RapidOCR 配置 `Det.limit_type=min` 时没有副作用（检测器每认一张图
  都按这张图的长边重设预处理参数，`min` 时各种长边拿到的参数相同；包里自带的配置与 `config_gpu.yaml` 都是）。`test_page_orientation`
  里的 `SharedDetectorConfigGuardTest` 守着这一条；换了别的配置，判朝向要改成占 `_ocr_lock`。
- 拼两条去重对不上时（接缝两边只有每行都一样的格子）按行数比例估计：重叠带里的行比估计的多时，多出来的那一两行会留两份——多一行比丢一行轻。

---

## 4. v1.2.0 稳定性设计（核心变更）

### 4.1 事件循环解锁 + 批次串行化（`main.py:46-50, 110-117`）

- OCR 是 CPU 密集同步操作，全部丢进 `run_in_executor` → **`/health` 永远可响应**，可区分"在处理"（`busy=true` + `busy_seconds`）与"挂死"。
- `asyncio.Lock` 保证同一时刻至多一个 OCR 批次：避免跨请求 OMP/GIL 争用与内存叠加（也是 OMP 死锁的诱因治理）。
- `/health`（`main.py` 的 `health()`）恒带：`status, engine, hybrid, workers, busy`，生效配置四项 `num_workers, intra_threads, inter_threads, chunk_pages`，以及 `online`（在线识别状态段，见 §3.4 与 §12）。仅 `busy=true` 时另带 `busy_seconds` 与 `busy_detail`（如 `xxx.pdf p17-32/191`）。

### 4.2 分块渲染（`main.py:51-52, 489-514`）

`OCR_CHUNK_PAGES=16`（env 可调）：渲染→OCR→释放 循环。此前整本 PDF 像素图常驻内存（191 页需数 GB），现峰值 ≈ 单块大小。进程若仍 OOM 崩溃，由 dev-supervise 守护循环 5s 拉起（PM2 `max_memory_restart` 语义随 PM2 退役移除）。

### 4.3 Watchdog 挂死自愈（`ocr_engine.py:630-686`）

```
_ocr_single()/ocr_image() 每次调用：
    _wd_begin(label) → engine.recognize() → _wd_end()

watchdog 守护线程（每 5s 巡检，OCR_WATCHDOG=1 默认开）：
    in_flight 且 elapsed > OCR_PAGE_TIMEOUT（默认 180s）
        → logger.critical("OCR watchdog: ... 卡死")
        → os._exit(1)          ← 线程无法取消 onnxruntime 死锁，只能杀进程
        → dev-supervise 守护循环 5s 拉起
        → 上游 BullMQ 任务重试
```

把"永久挂死需人工 kill"收敛为"≤ 阈值+5s 自愈"。设 `OCR_WATCHDOG=0` 可禁用。

### 4.4 GPU 误判防护（`ocr_engine.py:100-105, 129-133`）

`onnxruntime-gpu` 即使机器没有可用 CUDA 也会把 `CUDAExecutionProvider` 列进 `get_available_providers()`，运行时才在加载 `libonnxruntime_providers_cuda.so` 时报错回退（每次调用刷屏 + 变慢）。因此 GPU 判定需**同时满足三个条件**：

1. `CUDAExecutionProvider` 在 providers 列表中
2. `config_gpu.yaml` 存在（本目录）
3. `ctypes.util.find_library("cudart")` 非 None（真实 CUDA runtime 判据）

**当前机器**：条件 1、2 满足，条件 3 不满足（系统库路径无 libcudart，ldconfig 0 条）→ 启动日志 `No GPU, using CPU OCR`，**以 CPU 模式稳定运行**。

若未来要启用 GPU OCR：将 venv 内 `nvidia-cuda-runtime` 的 lib 目录（或系统 CUDA）加入 `LD_LIBRARY_PATH`（dev-supervise 所在 shell 的 env），重启即自动切换为 `config_gpu.yaml`（det/cls/rec 均为 PP-OCRv4 ONNX CUDA）。

### 4.5 OMP 线程限制（会话 env）

历史口径（procurement-ocr 用 `OMP_NUM_THREADS=8` 压 OpenMP 互掐）；**erp-ocr 不设 OMP env**——线程预算直接由 `OCR_INTRA_THREADS`/`OCR_INTER_THREADS` 在会话层收口（v1.3.0），限得更准。

---

## 5. 引擎实现细节

### 5.1 RapidOcrEngine（`ocr_engine.py:108-154`）

```python
use_gpu = CUDAExecutionProvider 可用 且 config_gpu.yaml 存在 且 cudart 可找到

if ~/.rapidocr/models/v5/{det_v5,rec_v5.onnx,ppocrv5_dict.txt} 齐全:
    PP-OCRv5 server 模型（本机未安装，自动回落）
else:
    PP-OCRv4 内置模型（当前实际使用）
    use_gpu 时额外传 config_path=config_gpu.yaml

recognize(arr) → result 每行 r[1] 用 \n 连接
```

- 模型：det `ch_PP-OCRv4_det_infer` / cls `ch_ppocr_mobile_v2.0` / rec `ch_PP-OCRv4_rec_infer`（rapidocr 包内置；`config_gpu.yaml` 中为相对路径）
- 输入图片先缩放到 `MAX_SIDE=3000`

### 5.2 EasyOcrEngine（`ocr_engine.py:159-170`）

代码保留但 **easyocr 未安装**（venv 无此包）。`.env` 设 `easy` 会在 warmup 抛 ImportError → 守护器重启循环。需要时先 `.venv/bin/pip install easyocr`。

### 5.3 OpenDataLoader / hybrid（`ocr_engine.py:175-500`）

```
HybridServerPool（ocr_engine.py:281）
  └── N 个 HybridServer 子进程（默认 HYBRID_WORKERS=2，端口 5002、5003）
        命令：opendataloader-pdf-hybrid --port 5002 --force-ocr
              --ocr-lang ch_sim,en --ocr-backend rapidocr
        就绪探测：轮询 /health（120s 超时）
        socks:// 代理自动改写为 socks5://（子进程 httpx 兼容）

OpendataloaderPdfParser（ocr_engine.py:325）
  ├── parse_pdf_local()           ← docling 本地，无 OCR
  ├── parse_pdf_hybrid()          ← 单服务器
  └── parse_pdf_hybrid_parallel() ← 页数均分 → ThreadPool 提交各服务器
                                    → PAGE_BREAK 分隔 → 按页号归并
```

**venv 补丁（必须）**：`opendataloader-pdf 1.11.2` 的 `hybrid_server.py` 原生只支持 EasyOCR 后端。`patches/hybrid_server_rapidocr.patch` 为其添加 `--ocr-backend {easyocr|rapidocr}`（rapidocr 走 docling `RapidOcrOptions`，ONNX 后端）。**当前 venv 已应用**；`pip install --upgrade opendataloader-pdf` 后补丁会丢失，需重放：

```bash
cd .venv/lib/python3.10/site-packages/opendataloader_pdf/
patch hybrid_server.py < ../../../../patches/hybrid_server_rapidocr.patch
```

---

## 6. 配置参考

### 6.1 环境变量（`ocr_engine.py`、`main.py`）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `OCR_ENGINE` | `rapid` | 引擎：`rapid` \| `easy` \| `opendataloader` |
| `OCR_MAX_SIDE` | `3000` | 图片长边超限自动缩放 |
| **`OCR_NUM_WORKERS`** | `2` | 页级并行 worker 数（v1.2 前写死 2）。实测保持 2 最快，见 §10.2 |
| **`OCR_INTRA_THREADS`** | `0`=不限 | onnxruntime 会话内线程（Global 级 kwargs 下推 Det/Cls/Rec）。**核多往上调的是这个数**，见 §10.2；镜像出厂默认 3 |
| **`OCR_INTER_THREADS`** | `0`=不限 | onnxruntime 会话间线程；镜像出厂默认 1 |
| **`OCR_CHUNK_PAGES`** | `16` | PDF 分块渲染页数（内存控制） |
| **`OCR_DEFAULT_DPI`** | `150` | 服务端 dpi Form 默认（客户端传参覆盖） |
| **`OCR_MAX_PAGES_DEFAULT`** | `200` | 服务端 max_pages Form 默认（客户端传参覆盖） |
| **`OCR_TEXT_LAYER_MIN_CHARS`** | `100` | 文字层快速路径阈值；`0`=禁用恒走 OCR。护栏：乱码层(U+FFFD)拒绝、位图面积>10% 页回退 OCR（嵌扫描证书场景） |
| `OCR_PAGE_TIMEOUT` | `180` | watchdog 单页超时秒数 |
| `OCR_WATCHDOG` | `1` | `0` 禁用 watchdog |
| `OCR_HYBRID_PORT` | `5002` | hybrid 起始端口（仅 opendataloader） |
| `OCR_HYBRID_WORKERS` | `2` | hybrid 子进程数（仅 opendataloader） |
| `OCR_HYBRID_LANG` | `ch_sim,en` | hybrid OCR 语言 |
| `OCR_HYBRID_OCR_ENGINE` | `rapidocr` | hybrid 后端（需补丁） |
| `OCR_HYBRID_DEVICE` | `cuda` | hybrid 声明参数 |
| `OCR_ONLINE_ENABLED` | 未设=关 | 在线识别开关（`main.py`）：字面量 `1` 才开启；未设 / 其它值 = 纯本机，与没有该功能时行为一致。详见 §3.4 |
| `DEEPSEEK_API_KEY` | 空 | 在线端点访问密钥，只用于 OCR 专用端点 `/v1/tools/ocr`；开关开了但为空 → 不启用，按本机运行并打一条 WARNING |
| `DEEPSEEK_OCR_URL` | `https://api.deepseek.com/v1/tools/ocr` | 在线端点完整地址，原样 POST；须为 `https` 地址，否则按未启用处理（见 §3.4 启用判定） |
| `OCR_ONLINE_CONCURRENCY` | `12` | 满档并发（同时在飞的在线上传份数），下限 1 |
| `OCR_ONLINE_CONCURRENCY_DEGRADED` | `8` | 降一档后的并发，下限 1；大于满档并发时按满档生效并告警一次 |
| `OCR_ONLINE_SHARD_MAX_MB` | `40` | 每份体积上限（MiB），下限 1 |
| `OCR_ONLINE_SHARD_MAX_PAGES` | `200` | 每份页数上限，下限 1 |
| `OCR_ONLINE_RECOVER_MS` | `300000` | 降档后尝试升回的冷却（毫秒），下限 1；升档条件与连续升档失败的冷却翻倍见 `DegradeState` |

**线程配置按实测定（2026-12-22；不再按「`OCR_NUM_WORKERS × OCR_INTRA_THREADS ≤ 核数`」配数）**：本机引擎单进程的扩展轴是每个 worker 的会话线程数 `OCR_INTRA_THREADS`，不是 worker 数——worker 保持 2、线程数往上调最快（2×8 对 2×3：开发机快三成，生产机快 14–23%——生产单核慢，那是瓶颈）；worker 加到 3 以上，同核数下都更慢。实际用核：开发机约为「worker 数 × 线程数」（2×8 是 16 核），生产机上 2×8 是 11 核；**容器 `cpus` 配额不低于实际用核的 1.5 倍**（瞬时峰高于平均）。生产机预设 `2×8` + `cpus: 20`（见 §8.4、§10.2；镜像出厂默认仍是 8 核机时期的 `2×3×1`，生产靠 `.env.ocr` 覆盖）。2026-11-04 那组对比（:8110 2×3 的 12 页 3.8s，:8100 不限线程 5.8s、总线程 86 对 117）说的是别超额抢占，不是线程越少越快。非法 env 值一律回落默认 + warn，不崩启动。

NestJS 消费端 env（`apps/api/.env`）9 项（2026-11-06 用户裁定推翻 11-05 零配置面，恢复 env 装配；全部带默认值，缺省零行为变化）：
`OCR_SERVICE_URL`（:8110）、`OCR_BATCH_PAGES`（40）、`OCR_BATCH_TIMEOUT_MS`（300000）、`OCR_IMAGE_TIMEOUT_MS`（120000）、`OCR_BATCH_RETRIES`（3）、`OCR_RETRY_DELAY_MS`（500）、`OCR_LARGE_FILE_MB`（20）、`OCR_CACHE_TTL_SECONDS`（604800）、`OCR_CACHE_MAX_ENTRY_KB`（2048）。非法值回落默认并 warn；服务端引擎调参仍在 services/ocr/.env。

2026-11-30 随在线识别新增 5 项（逐项说明见 `apps/api/.env.example`）：`OCR_ONLINE_BATCH_PAGES`（200，在线档批页数——`OCR_BATCH_PAGES` 自此只是本机档批页数）、`OCR_ONLINE_BATCH_CONCURRENCY`（12，在线档批并发上限；实际并发 = min(本项, 服务端 `/health` 上报的 `online.concurrency`)）、`OCR_ONLINE_BATCH_TIMEOUT_MS`（900000，在线档单请求超时）、`OCR_MODE_PROBE_TTL_MS`（60000，服务端模式探测结果的内存缓存时长）、`OCR_ONLINE_MAX_INFLIGHT_MB`（1000，在线档在飞请求体字节预算——单位是请求体字节，不是内存上限）。服务端模式由 `/health` 的 `online` 段决定：`enabled=true` 且 `concurrency>0` 才按在线档，否则（未开启、已回落本机、旧版服务没有这一段）按本机档。

### 6.2 托管参数（dev 链守护器，2026-11-16 起）

dev 托管收编 `pnpm dev` 链：`scripts/dev-supervise.sh ocr 8110 5 bash services/ocr/start.sh`——崩溃 5s 重启（watchdog 自杀→拉起）、TERM 整链退出不复活、端口被占则让位。历史 PM2 参数对照表（erp-ocr vs procurement-ocr）随 PM2 退役移除；仍有效的口径：线程控制走 `OCR_INTRA_THREADS` 会话层收口（.env，不设进程级 `OMP_NUM_THREADS`）；hybrid 相关 httpx 依赖需 `socks5://` 代理格式。

---

## 7. GPU 资源现状（RTX 5090 D, 24GB）

```
├── bge-m3 embedding vLLM (:8003)   ~2.3GB   pnpm dev 链 dev:embedding（守护）
├── OCR 服务                        CPU 模式（显存 0；GPU 判定条件见 §4.4）
└── 剩余显存                        可供未来启用 OCR CUDA / 其他模型
```

GLM-OCR vLLM（原 :8101，~2.2GB）已下线，相关 vLLM 环境适配补丁（glm_ocr.py 视频模态、Triton 头文件、FlashInfer CCCL 等）随引擎一并废弃，本文档不再记录。

---

## 8. 部署与启动

### 8.1 文件清单

| 文件 | 用途 |
|---|---|
| `main.py` | FastAPI 入口（路由、分块渲染、锁与 busy 状态） |
| `ocr_engine.py` | 引擎工厂 + watchdog + hybrid pool + opendataloader 解析 |
| `online_ocr.py` | 在线识别端点客户端（`/v1/tools/ocr` 直连、分片、按档位并发）与降级状态机 `DegradeState`；复读页补救链 `remediate_length_page`。依赖 `httpx`（两份 requirements 均已列） |
| `page_image.py` | 难页补救的图像处理（不碰识别引擎）：去红章、红通道、大津法二值化、上下分两条、转正、存成不带附加信息的 PNG。难页补救四个模块之一（2026-12-04），**镜像要拷**（§8.1 末） |
| `page_orientation.py` | 判页面顺时针转多少度就正：文字框长边横竖投票 + 引擎自带的 0/180 分类器（纯判定，引擎调用在 `ocr_engine.detect_page_rotation`） |
| `region_rescue.py` | 在线补救的「转正、分条」一步（`rescue_by_regions`）：转正后整页发一次 → 上下两条同时发 → 还复读的那条换红通道再发 |
| `text_fusion.py` | 文本合并（纯文本函数）：多路读数合并 `fuse_lines`（只添不删、要有旁证）、上下两条拼回一页 `merge_strip_texts`、统一社会信用代码校验位 |
| `config_gpu.yaml` | RapidOCR CUDA 配置（GPU 模式自动启用） |
| `start.sh` | 启动脚本：建 `.env`/`.venv`（`requirements.txt` 更新即重建）→ uvicorn :8110（`--workers 1`，不带 `--reload`）。平时不直接跑——常驻由 `scripts/services-up.sh ocr`（即 `pnpm dev:ocr`）拉起的守护器逐轮调用；端口/地址可用 `OCR_PORT`/`OCR_HOST` 改 |
| `requirements.txt` | Python 依赖（PyMuPDF 为 PDF 渲染器；pdf2image 已移除） |
| `patches/hybrid_server_rapidocr.patch` | venv 内 opendataloader 补丁的留档，升级后重放 |
| `test_main.py` | 单元测试（max_pages=0 只返回页数） |
| `test_ocr.py` | opendataloader hybrid 路径手动诊断脚本（`python test_ocr.py <pdf>`） |
| `test_config.py` | 配置解析单测（resolve_* / v5 kwargs） |
| `test_online_ocr.py` | 在线识别单元测试：分片、降级状态机、端点客户端、复读页补救链（假端点注入，不联网）；`/ocr` 在线分支编排的用例在 `test_main.py` |
| `test_page_image.py` / `test_text_fusion.py` / `test_page_orientation.py` / `test_region_rescue.py` | 难页补救四个模块的单元测试（图像处理、合并规则、朝向判定、转正分条；端点与引擎都是替身） |
| `test_ocr_quality_check.py` / `test_dockerfile.py` | 回归清单脚本本身的用例（样本怎么画、怎么比字段、清单怎么读——识别引擎用替身）；镜像文件清单的守卫（服务 import 到的本地模块都要在 Dockerfile 的 COPY 里） |
| `ocr_quality_check.py` | 难页识别回归清单（§13）：本机跑，不联网、不用密钥；不进镜像 |
| `.env.example` | 全量配置旋钮契约（含推荐预设 `2×3` 的注释） |
> **镜像逐个文件拷贝，加模块要同时改 Dockerfile**：`COPY main.py ocr_engine.py online_ocr.py page_image.py page_orientation.py region_rescue.py text_fusion.py config_gpu.yaml ./`。漏拷的后果是容器启动即 `ModuleNotFoundError`（2026-11-30 的 `online_ocr.py` 这样红过一次）。`test_dockerfile.py` 守着这条——服务 import 到的本地模块没写进 COPY，单测先红。改了 `services/ocr/` 下任何一个进镜像的文件，都要重新出镜像才到得了生产。


### 8.2 启动方式

```bash
# 本机常驻（dev 与日常都走这条）。根 package.json：dev:ocr = bash scripts/services-up.sh ocr——
#   「确保常驻后退出」，不是直接起服务：
pnpm dev:ocr        # 同 label 守护器已在跑 → 跳过（按进程判定，不按端口）；
                     #   :8110 被无守护器的裸实例占着 → 跳过并提示（不接管不叠树）；
                     #   否则 setsid 脱离终端拉起守护器
                     #   scripts/dev-supervise.sh ocr 8110 5 bash services/ocr/start.sh
                     #   （子进程崩溃 5s 重启、TERM 整链退出不复活）。pnpm dev 的 dev:ocr / dev:embedding
                     #   成员就是这一条——重启 dev 链不连带这两个常驻服务（2026-11-19 起）
                     #   日志 /tmp/water-erp-service-ocr.log：[ocr] 前缀的是守护器行，其余是服务自身输出；
                     #   不在 dev 链面板里

# start.sh（守护器逐轮调用，也可手动跑）：缺 .env 则从 .env.example 复制；缺 .venv/.ready 或
#   requirements.txt 比它新 → 重建 venv；最后 exec uvicorn main:app（--workers 1，不带 --reload）
OCR_PORT=8111 bash services/ocr/start.sh   # 端口/地址可参数化（OCR_PORT/OCR_HOST），与常驻实例并存验证用

# 改了 services/ocr/.env 或本目录代码：进程不会自己重载，pnpm dev:ocr 对已在跑的实例也只是确认常驻——
#   直接结束 :8110 的 uvicorn 进程，守护器 5s 后按新配置拉起
# 停：pnpm services:down（= dev-kill --services，只停常驻服务）；pnpm dev:kill 默认不清常驻服务，
#   --all 全量连清；--list 干跑

# 前台调试想盯着跑（不经 services-up）
bash scripts/dev-supervise.sh ocr 8110 5 bash services/ocr/start.sh

# 健康检查（含生效配置与在线识别档位上报）
curl localhost:8110/health
# {"status":"ok","engine":"rapid","num_workers":2,"intra_threads":3,...}
```

> **接管记录（2026-11-04）**：ERP API `OCR_SERVICE_URL` 由 procurement :8100 切至自管 `erp-ocr` :8110；procurement-ocr（:8100）属 procurement 项目、继续自用。生产部署为 Docker（海光 32 核虚拟机、无 GPU，2026-12-22 扩容自 8 核；现网识别容器限额 32 核，见 §8.4），本机调试完成后整体替换。
> **2026-11-16**：procurement 项目停用（:8100/:8003 随之退役）；erp-ocr 改由 `pnpm dev` 链 dev-supervise 守护，PM2 轨整体退役（`ecosystem.config.js` 删除）。

> **在线识别的生产前置项（2026-11-30 起；是上线闸门，不是已完成事项。1–5 均未验证；6–9 是 2026-12-01 终审补记的四条关系——启用生产前分别要裁定、要看、要量、要确认，其中第 6 条同日已裁定：先不动、启用后看日志再定）**：
> 1. OCR 容器出网到 `https://api.deepseek.com/v1/tools/ocr` 可达（生产出口有过拒连事件）；客户端直连、不读环境里的代理变量（§3.4）。
> 2. 生产上行带宽实测（本机直连 9–23 MB/s；生产未量）。
> 3. 重建 OCR 镜像并换到生产：走发布脚本（`water-erp/scripts/release/`，见 §8.4）——标签就是本目录 `main.py` 的版本号，**改了进镜像的文件先升版本号**（代码变了、版本号没升，第 0 步预检会停）；第 1 步出包前先跑本目录的单测，构建后冒烟；后端机第 C 步换容器。API 侧本批也改了（在线分档、缓存分桶），`api` 与 `ai-worker` 镜像同批出。**次序按脚本的编号：先接口（第 B2 步）后识别（第 C 步）**，与这一条早先写的相反——开关关着时两种次序都安全：新版 API 读旧版识别服务的 `/health`、没有 `online` 段时按本机档处理，不会出错，只是在线不生效。要紧的是开关最后开（第 4 条）：旧版 API 不会带 `engine=local`（知识库后台解析也会走在线），且它的单批超时缺省 300 秒、批 40 页，对不上在线分支「在线单份最长 240 秒 + 回落本机补识别」的耗时，端点迟迟不应答时单批可能超时。（2026-12-09 按发布脚本改写）
> 4. 开关与密钥在后端机的 `/home/OCR/.env.ocr`（权限 600）：第 C 步换容器时没有就新建一份（开关关、密钥留空）并经 `env_file` 挂进容器，不用往 compose 覆盖层回灌条目；两边都是新版本、稳定以后填上密钥，用 `24-be-ocr-online.sh` 打开（`--off` 关掉）。（2026-12-09 按发布脚本改写）
> 5. 部署后冒烟：开关关、开两态各验一次（`/health` 的 `online` 段、小标书 `/ocr` 响应的 `engine`、健康页卡片副行）。
> 6. **已裁定（2026-12-01）——缓存条目上限与 200 页在线批**：API 侧 `OCR_CACHE_MAX_ENTRY_KB` 缺省 2048，批结果的缓存条目里文本存了两遍（整批 `text` 与 `pages[]` 各页文本），文字密集的 200 页在线批会超限而不留存（日志一条 `OCR cache skip store`），重跑或重试要重新识别（在线按页计费）。用户已裁定（2026-12-01）：**先都不动，启用生产后看日志里 `OCR cache skip store` 出现的频率再定**；届时两条路——在 API 的环境配置里调高 `OCR_CACHE_MAX_ENTRY_KB`，或让批条目不重复存文本。在那之前这类批吃不到缓存。本项只记关系，不改代码。
> 7. **要看——API 进程内存与在飞请求体**：`OCR_ONLINE_MAX_INFLIGHT_MB`（缺省 1000）计的是请求体字节而不是内存，且**每个进程各一份预算**；API 与 ai-bid worker 是两个进程、各建一个 `OcrService`，缺省下两个进程合计可有约 2 GB 请求体同时在途（发往在线端点的份数不因此翻倍——OCR 服务按档位放行）。本机 2026-12-01 实测（单进程、缺省预算）：等待应答期间常驻约 1.1–1.5 GB、上传瞬时峰值约 2.1–3.0 GB——Node 内置 fetch 给每个未应答的请求保留一份完整请求体。生产按机器实际内存定这项预算，两个进程合起来看。
> 8. **要量——冒烟不只验开关**：在第 5 条之外，12 路并发、真实体量文档下量 `/health` 的时延与 OCR 容器内存。本服务全部 PyMuPDF 调用（打开文档、逐页取文字层与位图占比、切份 `insert_pdf` + `tobytes`、单页渲染）都在事件循环线程上同步执行，期间 `/health` 与其它请求排队；排队多久、内存涨到多少没有量过。
> 9. **要确认——账号并发上限是否与对话流量共用**：在线识别满档 12 路，复读页补救另有 3 路；对话模型调用另受 `LLM_MAX_CONCURRENCY`（缺省 10，也是每进程一份）约束。OCR 端点与对话端点是否共用同一个账号级并发上限，离线无法核实；若共用，生产上两边会互相挤占，在线侧被挤表现为 429 降档。启用前向服务商确认，必要时按合计路数下调 `OCR_ONLINE_CONCURRENCY`。

### 8.3 NestJS 调用方（`apps/api/src/local-ai/ocr.service.ts`）

- 上传 PDF > 阈值时**客户端分批**：`page_range`，批页数按服务端模式分档——本机档 `OCR_BATCH_PAGES`（缺省 40 页）/ 在线档 `OCR_ONLINE_BATCH_PAGES`（缺省 200 页），不携带 dpi（服务端 `OCR_DEFAULT_DPI` 唯一权威）；
- 服务端另有 `OCR_CHUNK_PAGES` 分块渲染兜底，两层分批互补；
- 请求失败由 BullMQ 队列重试，与 watchdog 自愈闭环配合。

### 8.4 镜像出包与生产发布

- **标签就是版本号**：`main.py` 里 `app = FastAPI(title="OCR Service", version="x.y.z")` 的 `version`。会进镜像的文件（`Dockerfile` 里 COPY 的源文件、`requirements-prod.txt`、`Dockerfile` 本身）改了就先升版本号再出包——预检见到「出包目录里同标签的包之后这些文件变过、版本号没升」会停；确认要沿用同一个标签，第 0 步预检时带 `--ocr-tag 标签`。
- **走哪几篇脚本**（`water-erp/scripts/release/README.md`）：打包机第 0 步预检（`10-pack-preflight.sh`）→ 第 1 步出包（`11-pack-build.sh`：先跑本目录的单测，再构建、打来源标签、起临时容器冒烟——开关关时验合成扫描件与文字页各一条，开关开时验合成扫描件；导出不带压缩的 `water-erp-ocr-<版本号>.tar`；清单里记 `OCR_UNITTEST`）→ 第 2 步搬运（`12`）→ 后端机第 C 步换容器（`23-be-deploy-ocr.sh`）→ 稳定以后第 D 步打开在线识别（`24-be-ocr-online.sh`）。回退：`29-be-rollback.sh ocr`。
- **现网起法**（2026-12-03 现网 `docker inspect`）：后端机 `/home/OCR` 下的 compose 单独项目（2026-12-11 起迁自 `/root/ocr`，旧目录退役）——编排文件 `/home/OCR/docker-compose.ocr-run.yml`（不在仓库，12-11 简化版），compose 2.24.7；容器 `water-erp-be-ocr`，host 网络占 8100，限额 8 核 → 2026-12-22 生产机扩到 32 核后改为 `cpus: 20`、`.env.ocr` 覆盖线程配置 `2×8×1`，两项都已重建生效（`/health` 出 `num_workers 2 / intra_threads 8 / inter_threads 1`；取值的来由见 §10.2）。**核对 `env_file` 里的值不要用 `docker-compose config`**：现网这个版本（2.24.7）不展开 `env_file`、只列文件路径，`config | grep` 对不出任何行（打包机的 v5.1.0 会把值并进 `environment`，两边行为不同；2026-12-22 在生产上对过一次空的）——看 `/health`，或 `docker exec water-erp-be-ocr env | grep OCR_`，健康检查 15 秒 / 超时 5 秒 / 重试 20 次 / 启动宽限 300 秒。第 C 步就在这个目录、用这个文件名只重建 `ocr` 一个服务。
- **同名标签、两个构建**：三包同源，每一轮发布都重新构建识别镜像——识别代码没变的发布，包里的标签和后端机上已有的是同一个（文件层相同、只差来源标签，警示按这个说；文件层真不同才说「内容不同」）。第 C 步不拦：导入一出完（赶在来源标签核对和「现在重建？」之前）发现同名的标签换成了别的构建，就给原来那个构建打一个 `water-erp-ocr:prev-<标签>-<时间>` 的留档标签；换之前容器跑的就是它（容器创建时用的名字已经让给新的构建）的话，回退记录（`/home/OCR/.release-prev-tag`）同一刻就指向这个留档标签——之后停在哪儿、重跑，回退都回得到它。重跑时认容器：容器创建时用的名字已经指着别的构建，就按镜像找到现成的留档标签，没有才再打一个。
- **在「现在重建？」取消，或提问之前中断**（回答不是 `y`、运行时没有终端、Ctrl-C、断线、改完的编排校验没过停下）：这一步改过的文件——编排文件、插值文件里的标签变量、这一次新建的 `.env.ocr`——都会还原，容器不动，提示里写明还原了什么；导入的镜像、留档标签和回退记录留着（同名换了内容的那一次，提示里还给让标签指回原来构建的 `docker tag` 命令）。重建开始以后的失败不还原，报错里给手工还原的命令——那几句按这一次的实际情况给：同名换了内容时写的是按留档标签回退的命令（只还原编排文件，起回来的还是新构建）；镜像写成 `${变量}` 时带插值文件怎么还原。
- **密钥与开关**只在后端机的 `/home/OCR/.env.ocr`（权限 600），经 `env_file` 挂进容器；第 C 步没有这个文件就新建一份（开关关、密钥留空）。不进镜像、不进包、不进仓库。

---

## 9. 扫描件判断逻辑（`main.py:467-474`、`ocr_engine.py:503-511`）

```python
def _is_scanned(pages) -> bool:
    # >50% 的页 text 以 "![image" 开头且长度 <200 → 扫描件
```

docling 解析扫描件时无法提取文字，页面输出为图片占位符 `![image](input_images/page_N.jpg)`，此规则检测该模式。

---

## 10. 性能参考

### 10.1 文字层快速路径（2026-11-04 v1.3.0 双实例实测，:8110 预算 2×3 vs :8100 无限制）

| 场景 | :8110（2×3 预算 + 快速路径） | :8100（无限线程，全量 OCR） |
|------|------|------|
| 文字 PDF 3 页 | **0.01s**（文字层快速路径，source=text-layer） | 2.29s（全量 OCR）→ **提速 450×** |
| 扫描件 2 页 | 1.15s，输出与 :8100 逐字符一致 | 0.90s |
| PNG 单图 | 0.65s，输出一致 | 0.50s |
| 扫描件 12 页 | 3.8s（总线程 86） | 5.8s（总线程 117） |

> 快速路径对数字原生 PDF（Word 导出标书）是数量级收益；线程超额抢占反而慢（12 页那行）。NestJS 侧结果缓存使 rerun/重试场景零重复 OCR。

### 10.2 线程配置基准（worker 数 × 会话线程数，2026-12-22；生产预设值的出处）

**怎么测的**：生产镜像 `water-erp-ocr:1.4.2` 另起一次性容器（`docker run --rm --network none --cpus <配额>`，配置经 `-e OCR_NUM_WORKERS`／`-e OCR_INTRA_THREADS` 传入——与生产 `env_file` 同一个入口），脚本 `生产服务器脚本/10.60.14.14/ocr-bench/bench_ocr_matrix.py`（打包机，不在仓库）走 `_ocr_pdf` 同一条路径：16 页一块 → `get_pixmap(150 dpi)` → `ocr_engine.ocr_images`（线程池 + 共用的引擎实例）；模型加载与首两页不计入。样本＝真实标书（140 页 A4 纯扫描件）前 48 页，每档一个新容器，跑两轮（第二轮倒序）。开发机 24 核（Core Ultra 9 285K，**大小核**：8 个核最高 6.9–7.2 GHz、16 个核 6.5 GHz），计时期间他人进程占 0.8–1.6 核；各档识别文本逐字相同。

| 配置 | 48 页耗时（两轮） | 秒/页 | 平均用核 | 内存峰值 |
|---|---|---|---|---|
| 2×3（镜像出厂默认；生产 2026-12-22 前的值） | 37.4 / 36.9s | 0.78 | 5.7 | 1.7 GB |
| 2×4 | 32.9 / 31.2s | 0.67 | 7.8 | 1.7 GB |
| 2×6（一轮） | 27.3s | 0.57 | 12.2 | 1.7 GB |
| 2×7（一轮） | 26.2s | 0.55 | 13.9 | 1.7 GB |
| **2×8** | **24.3 / 25.5s** | **0.52** | 16.0 | 1.7 GB |
| 2×9（一轮） | 26.3s | 0.55 | 17.8 | 1.7 GB |
| 2×10 | 30.9 / 29.8s | 0.63 | 18.1 | 1.7 GB |
| 2×12 | 34.2 / 33.8s | 0.71 | 19.8 | 1.8 GB |
| 1×8 | 28.3 / 28.2s | 0.59 | 16.7 | 1.2 GB |
| 1×16（一轮） | 60.2s | 1.25 | 21.1 | 1.2 GB |
| 3×8 | 28.8 / 27.2s | 0.58 | 15.5 | 2.1 GB |
| 4×4 | 32.9 / 32.9s | 0.69 | 9.1 | 2.5 GB |
| 4×3 | 35.3 / 35.0s | 0.73 | 7.3 | 2.5 GB |
| 6×4 | 36.2 / 35.8s | 0.75 | 10.5 | 3.1 GB |
| 8×4 | 38.2 / 38.0s | 0.79 | 11.8 | 3.5 GB |

- **配额灵敏度**（2×8 只改编排的 `cpus`）：16 核 30.1s、18 核 27.7s、20 核 27.2s、24 核 24.8s——平均用 16 核，配额要 24 才不被卡。4×4 放进 8 核配额是 42.0s，比 2×3 还慢。（生产机上的两档见下面「生产机复测」。）
- **换一段页复核**：同一样本 49–140 页（92 页正文，比前 48 页重）2×3 100.1s、2×8 69.5s，快 30.5%。
- **读数（开发机这张表）**：① 扩展轴是会话线程数——并行数保持 2，线程 3→8 快三成，8 为顶，9–12 回落；② 并行数不是扩展轴——同样 16 条线程，2×8 快于 3×8 与 1×8；worker 加到 8（8×4）也只用 11.8 核，而且更慢；③ 并行数 2 的各档内存都在 1.7 GB 上下，并行数越多内存越高；④ 线程配置与 `cpus` 配额要一起看（§6.1）。
- **和 2026-11-19 那张表的关系**（报告在打包机 `~/桌面/ocr-compare-2026-11-19/REPORT.md`，不在仓库）：4×4 127.3s、8×2 156.4s、8×4 149.6s、12×2 161.6s（同一份标书 140 页、经 `/ocr`），结论「加 worker 不提速、4×4 是甜点位」只对 worker 数成立——那张表没有 4 个 worker 以下的档，也没有线程数超过 4 的档。
- **没测的（开发机这批）**：单页图片请求只受线程数影响、没有并行可言，没有单独量；`OCR_CHUNK_PAGES` 没动过。

**生产机复测（2026-12-22，海光 C86 7390 32 核同构 2.7 GHz；`ocr-bench/ocr-bench.sh`，一次性容器配额 28 核，同一份样本、识别文本指纹与开发机一致）**：

| 配置 | 48 页耗时 | 秒/页 | 平均用核 | 内存峰值 |
|---|---|---|---|---|
| 2×3（生产当时的值；首、尾各一次） | 129.2 / 143.8s | 2.69 / 3.00 | 4.4 | 1.7 GB |
| 2×6 | 113.1s | 2.36 | 8.1 | 1.8 GB |
| **2×8**（两次） | **110.9 / 112.1s** | **2.31 / 2.34** | 10.6–11.0 | 1.8 GB |
| 2×10 | 119.8s | 2.50 | 13.6 | 1.9 GB |
| 2×12 | 117.9s | 2.46 | 16.3 | 1.9 GB |
| 3×8 | 119.3s | 2.49 | 13.0 | 2.3 GB |

- **最优同样是 2×8**，比 2×3 快 14–23%（两次 2×3 差 11%：同样的活第二次多花了 8% 的 CPU 时间——这台虚拟机的单核速度本身在漂，生产上的数带一成上下的噪声）。
- **生产的单核比开发机慢得多**：同是 2×3，每页 2.7–3.0s，开发机是 0.78s（与 2026-11-24 那次生产实况的 36 页 103s 吻合）。线程加上去并行效率也低：2×8 花的 CPU 时间是 2×3 的两倍，只换来一到两成速度；2×12 用了 16 核也不比 2×8 快。**瓶颈是单核速度，放宽线程配置的收益有限。**
- **生产上的配额灵敏度**（同日 13:09，`OCR_BENCH_QUOTA=<配额> bash ocr-bench.sh "2 8"`，每档一轮）：配额 16 核 112.6s（自用 10.7 核）、配额 20 核 107.2s（10.8 核），对配额 28 核下的 110.9 / 112.1s——都不卡。配额 16 是用核的 1.49 倍，与开发机「1.5 倍起不卡」一致（耗时 × 平均用核，四轮都在 1160–1235 秒）。
- **编排 `cpus` 取 20**（用核的 1.85 倍），不取 16：16 正在不卡的下沿、只跑了一轮，而且同一个容器里在线路径的 PDF 重建、难页图像处理与本机批次共用这份配额。取 20 的另一个考虑是同机其余服务：`cpus` 是上限不是占用，识别在跑时其余服务有 21 核以上；最坏（识别顶满配额）时还剩 12 核——扩容前整机只有 8 核、识别不设限，所有服务连识别一起挤在这 8 核里。**其余服务在开标、AI 分析时的用核没有实测**（基准那十几分钟〔午休〕里同机其余容器加系统一共 0.2–0.6 核；接口与分析进程各是单个 Node 进程，同机还有向量库、redis、minio、erp-llm、erp-embed）。要在生产上核：`docker stats --no-stream`（100%＝1 个核）加 `cat /proc/loadavg`，挑开标或 AI 分析在跑的时候看。
- **再往上**：单进程到 2×8 就到顶（20 核上下）。2026-11-19 报告推荐的「横向多副本」（`OCR_SERVICE_URL` 逗号列表）在在线识别上线后不能直接用——接口探测模式每次只探一个副本（`apps/api/src/local-ai/ocr.service.ts` 的 `getOcrMode` 走 `nextBaseUrl`），12 路在线并发上限与降级档位是每个识别进程各一份，多副本会让合计在飞路数超过账号上限、各副本各自降档，须另行设计。

### 10.3 并发时的行为（2026-12-22；多人同时调识别时谁等谁）

- **在线档是排队，不是拒绝**：所有请求的分片（每份 ≤ 200 页且 ≤ 40 MiB）排同一条队，全进程同时最多 12 份在飞（降档后 8 份），超出的在识别服务里等额度（`_TierGate`）；复读页补救另限 3 路（账号并发上限 15）。一份的超时由接口侧 `OCR_ONLINE_BATCH_TIMEOUT_MS`（缺省 900 秒）管。吞吐实测在打包机 `~/桌面/ocr-compare-2026-11-26/REPORT.md`：12 份 × 150 页共 1,800 页 45.2 秒（39.8 页/秒），无 429。**切分与重建上传件是事件循环线程上的同步步骤**（PyMuPDF 非线程安全，不下放 executor），多请求之间依次做：开发机 140 页 26.6 MB 一份 0.15–0.16 秒；生产机 150 页 27 MB 一份约 0.3 秒（2026-12-22 自检实测）——12 份同时到时，第一份开始连端点之前要等 3.7 秒（开发机 1.4 秒），这段时间识别服务不处理别的请求。
- **本机档吞吐不随并发变**：`_ocr_lock` 按「一批 16 页」持有、不是整份文档，同时到达的几份按批轮流；引擎一批就被占满，所以并发只是让每份都等到后面才完成。开发机实测（4×4，32 页纯扫描件，直接调 `/ocr` 带 `engine=local`）：单份 20.7 秒；两份同时 31.5 / 41.1 秒；四份同时 52.3 / 63.3 / 71.8 / 81.0 秒——合计墙钟 41.1 秒、81.0 秒，是单份的 2 倍、4 倍。接口侧 `OCR_LOCAL_MAX_CONCURRENCY`（缺省 2；接口与分析进程各一份）之外的请求在进程里等，不发给识别服务。
- **由上两条推出的边界（生产 2×8，2.31 秒/页）**：本机档约 26 页/分钟。超过 `OCR_LARGE_FILE_MB`（生产 20 MB）的文件按 `OCR_BATCH_PAGES`（生产 20 页）一批发，每批 46 秒上下，不受下面这条限制；**20 MB 以内的文件整份一次请求**，一份的超时是 `OCR_BATCH_TIMEOUT_MS`（生产 600 秒）——单份以约 260 页为界，同时在飞的两份以页数之和为界，后完成的那份过了 600 秒被接口放弃（单请求路径不重试，分批路径重试 3 次）。知识库解析队列并发 1（`KNOWLEDGE_PARSE_CONCURRENCY`），同一时刻只有一份在识别，后面的文件排队等。在线档落到本机档的冷却期（连续两个请求不可用后至少 5 分钟）里，多页扫描件都挤在这条单车道上。
- **在线档 12 份同时直发（2026-12-22 开发机实测；量具 `生产服务器脚本/10.60.14.14/ocr-bench/ocr-bench-online.sh`，打包机，不在仓库）**：用同一个镜像另起一次性容器，拿镜像里与服务同一份 `OnlineOcrClient`，把样本按页序错开做成 12 份同时发。每份按四段计时——准备（切分重建、等额度）→ 建连（域名解析、建连、握手）→ 上传（请求体开始发 → 对端全部确认）→ 等应答（对端确认 → 应答体收完），四段之和与总用时对得上。上传不按「请求体写完」算：内核缓冲会先吞下几兆，按写完算开发机 103 MB 提前 0.8 秒就「传完」了。量具的离线自检拿限速假端点核对过（12 份 × 27 MB，单份量到 0.98 MB/s、名义 1.00）。

  | 12 份同时发（每份） | 墙钟 | 上传合计 | 等应答（单份） | 进程内存峰值 |
  |---|---|---|---|---|
  | 24 页 / 4.2 MB（共 51 MB） | 18.8s | 27.0 MB/s（5.3–7.2s） | 10.3s × 11、12.4s × 1 | 352 MB |
  | 48 页 / 8.6 MB（共 103 MB） | 22.8s | 22.3 MB/s（5.6–10.2s） | 12.3–12.9s | 618 MB |

  - 端点对 12 份是并行处理的：48 页一份，12 份的等应答都落在 12.3–12.9 秒；24 页一份 11 份在 10.3 秒。6 页的小份差得远（两次分别是 2.1–10.6 秒，成 2、4、8、10 秒几簇），原因没查。
  - 开发机出口在这个规模下不是瓶颈：12 条连接合计 22–27 MB/s，单份上传 0.4–4.6 秒，远小于等应答。
  - 内存峰值：待发 51 MB → 352 MB，103 MB → 618 MB（离线自检 324 MB → 1013 MB）。
  - 开发机上容器里每解析一次 `api.deepseek.com` 要 5.04 秒——守护进程配置把容器的域名服务器指到 8.8.8.8（这台机器上不通，超时后才问 114.114.114.114），所以 12 份的「建连」都是 5.1 秒。这是开发机自己的问题；生产上多少，看生产那次输出的「域名解析」一行。
  - **生产机上的自检已过**（2026-12-22，用户在后端机跑 `--selftest`，不联网、不计费）：量具的机制在生产内核上量得准——12 份 × 27 MB，单份 0.98 MB/s、名义 1.00，合计 11.7 对 12.0；内存峰值 1014 MB，与开发机一致；切分重建的 0.3 秒见本节第一条。自检暴露过量具的两处错，都已改：第一版「传完到收到应答头」从「交给内核」起算，比「传完到收完」还大（第二版改从对端确认起算，并在自检里加了「不能比收完还晚」的核对，生产上重跑通过）；第二版表里每份的时间从「这一份排到处理」起算、不是从这一批到达起算，排在后面的份「准备」「总」两栏偏小（第三版改从到达起算并加了核对）。自检拿假端点估不出真实链路的内存：同样 12 份 × 27 MB，自检峰值 1016 MB，真发是 1775 MB（见下一条）。
- **在线档 12 份同时直发的生产实测（2026-12-23 09:26，后端机，满档 12 路；量具同上、当时是第二版；原始输出在打包机 `~/桌面/ocr-compare-2026-12-22/out/production-live-12x150.txt`）**：12 份 × 每份 150 页（各 27 MB，共 323.5 MB）同时发，**1800 页全部认出、失败 0、没有 429、档位不变**；墙钟 28.1 秒（64 页/秒），费用约 2.7 元。时间都从 12 份到达算起：

  | 段 | 生产实测 | 说明 |
  |---|---|---|
  | 准备 | 3.7s | 12 份的切分重建依次做完，第 3.7 秒才有请求开始连端点（见本节第一条） |
  | 建连 | 0.03–0.05s（两份 0.16、0.57s） | 域名解析 0.01 秒、解析到 5 个地址——开发机上的 5.04 秒是开发机自己的问题，生产没有 |
  | 上传 | 4.2s（第 3.8 → 8.0 秒） | 323.5 MB，全程平均 75.6 MB/s；网卡交叉核对 326.4 MB、第 4.6 → 8.0 秒、平均 95.2 MB/s、稳态 107.8 MB/s（头 0.8 秒几乎没出网卡，应是连接起步，原因没查）；单条连接 7.1–12.8 MB/s，单份 2.1–3.8 秒 |
  | 等应答 | 17.3–20.9s（单份） | 传完到收到应答头 0.3–2.2 秒；12 份相差不到 4 秒——端点 12 份并行处理 |
  | 内存 | 峰值 1775 MB | 起点 359 MB；比离线自检的 1016 MB 高 760 MB，真实链路多出来的部分（加密套接字的发送缓冲、真实应答）没有拆开量 |

  - **每份从到达到拿到结果 23.3–28.1 秒**；从发送算起 20–24 秒，与生产单份 140 页主批 20.7 秒（2026-12-11）同量级——12 路并发没有互相拖慢，吞吐约为单份的 9 倍（64 对约 7 页/秒）。
  - **出口不是瓶颈**：上传只占墙钟的 4.2 秒。约 108 MB/s 是不是出口上限没量（这次只有 12 条连接在跑）；单独发一份的上传速度也没量。
  - **推算（没实测）**：20 人各传 150 页同时到，前 12 份 28 秒回来，后 8 份在识别服务里等额度，主批约 50 秒内全部回来；复读页补救（另限 3 路）另算。
  - 12 份同时到时识别服务有 3.7 秒不处理别的请求（含 `/health`）。接口探测 `/health` 的超时是 3 秒，探测失败按本机档缓存 5 秒并告警（`apps/api/src/local-ai/ocr.service.ts` 的 `getOcrMode`）——要有别的请求恰好在这 3.7 秒的头 0.7 秒里触发探测才会撞上；这次没有发生，属推断。
- **没量过的**：超过 12 份同时到时识别服务里的排队（量具 `OCR_BENCH_ONLINE_DOCS=24` 可量，约 5.4 元）；多人并发下的复读页补救；接口进程在飞请求体的内存（≤ `OCR_LARGE_FILE_MB` 的单请求路径没有预算闸，预算只管分批路径）；生产上的真实多人并发；单独发一份时的上传速度、出口的上限。量具（第三版，指纹 `8466ade7f9cd8b5e…`，在打包机）的用法：拷到后端机 `/home/OCR/ocr-bench/`（和 `ocr-sample-48p.pdf` 放一起），换过文件先 `bash ocr-bench-online.sh --selftest`（不联网、不计费，约 1 分钟）走一遍，再 `bash ocr-bench-online.sh`（12 份 × 150 页，约 2.7 元；先做出网检查、再问一句才发；输出留 `ocr-bench-online.last.txt`）；它和在跑的服务共用账号并发上限 15，挑没人传扫描件的时候跑。量具只走在线主批这一条路，不含复读页补救，也不含接口进程那头的在飞内存。原始输出在打包机 `~/桌面/ocr-compare-2026-12-22/REPORT.md` 第八、九节。

---

## 11. 引擎选择建议

```
Q1: PDF 是纯文字型还是扫描件？
    ├── 纯文字型 → opendataloader（直接提取，毫秒级；需 hybrid 补丁环境）
    └── 扫描件 / 混合 / 不确定
        └── 以中文为主的投标文件 → rapid（当前默认，准确稳定，零外部依赖）

当前默认: rapid ✅  —— 中文投标文件场景，且不依赖 venv 补丁与子进程
easy     仅在需要多语言混排且接受安装 easyocr/torch 时考虑
```

---

## 12. 故障排查

| 症状 | 可能原因 | 排查 |
|------|---------|------|
| `/health` 正常但 `busy=true` 很久 | 大批次在处理（正常） | 看 `busy_seconds`/`busy_detail`（含文件名与页码进度） |
| 进程反复重启，日志含 `OCR watchdog` | 单页 recognize 卡死超 180s | erp-ocr 查 `OCR_INTRA_THREADS` 预算；偶发属自愈设计；频繁则查 OMP/驱动 |
| 日志 `No GPU, using CPU OCR` 但期望 GPU | libcudart 不在库路径 | 见 §4.4，设 `LD_LIBRARY_PATH` 后重启 |
| OCR 返回空文本 | 空白扫描件 / 置信度过滤 | `curl /health`；人工看渲染图清晰度 |
| 日志 `Using PP-OCRv4 default models` | 正常 | v5 模型未装；要 v5 需放 `~/.rapidocr/models/v5/` |
| 选 `easy` 后守护器重启循环 | easyocr 未安装 | `.venv/bin/pip install easyocr` 或改回 `rapid` |
| hybrid 启动失败 / 无 `--ocr-backend` | pip 升级后 venv 补丁丢失 | 重放 `patches/hybrid_server_rapidocr.patch`（§5.3） |
| Hybrid 服务器离线 | 子进程崩溃 | `curl localhost:5002/health`；看 `/tmp/water-erp-service-ocr.log`（常驻后不在 dev 链面板） |
| httpx 代理报错 | `socks://` 不被识别 | 生产 env 已设 `socks5://`；代码侧自动改写子进程代理 |
| GPU OOM / 显存争抢 | 多模型共存 | `nvidia-smi`；OCR 当前 CPU 模式不占显存 |
| 想知道此刻由谁识别 | — | `curl …/health` 看 `online` 段：`enabled=false` = 未开启（或密钥为空、端点地址不是 `https`、`opendataloader` 引擎——原因见启动日志的 `OCR online status:` 行）；`enabled=true` 时看 `level`——`full` / `degraded` 按对应并发走在线，`local` = 在线已回落本机（冷却期满自动升档）；`concurrency` 是此刻生效的并发。系统健康页「文字识别」瓷片的副行（悬浮名称「OCR 识别服务」）与它同源 |
| 开关开了却没走在线 | 未启用 / 档位已是 local / 该请求本就恒用本机 / API 侧缓存 | 看启动日志的 WARNING「在线识别未启用：…」与 `/health` 的 `online.level`；带 `engine=local` 的请求、单页图片、文字层可信的页本来就不进在线（§3.4）；API 侧的模式探测结果缓存 `OCR_MODE_PROBE_TTL_MS`（缺省 60 秒；探测**失败**的结果只缓存 5 秒并打一条 WARN）、识别结果缓存 7 天——刚打开的开关最长一分钟后才被 API 看到，重跑已识别过的文件直接命中缓存、不发请求 |
| 日志前缀 `[online-ocr]` | 正常 | 每个走在线的请求结束打一行汇总（`engine= level= pages= text_layer= online= local= blank= repeat= remediated= elapsed=`），每个在线批次一行（`shards=` 在线份数、`pages=`、`failed=`、`degrade=`、`level=`）——只有计数与耗时。有失败的批次另有一行 WARNING `[online-ocr] batch failures failed=N <原因>=条数[细节] … degrade= level=`：原因取自封闭集合（`http_429` / `http_auth` / `http_5xx` / `http_4xx` / `transport_error` / `timeout` / `missing_pages` / `bad_json` / `bad_payload` / `gate_local`），方括号里 HTTP 失败是状态码、传输错是异常类名、缺页是缺的页数——入口已是 `local` 档时同样有一行（`gate_local=1 level=local`）。全部日志都不含响应体、页文本、密钥、请求头；复读页补救的行以 `remediate page=` 开头，非 2xx 只记状态码、畸形 2xx 只记载荷形状 |
| 日志 `[online-ocr] batch failures` | 该批次有页没拿到在线文本 | 按原因对号：`http_auth` = 密钥无效或无权限；`transport_error` = 连接被拒 / 断开 / 读超时等传输层错误（异常类名在方括号里）；`http_5xx` = 端点服务端错误；`http_4xx`（常见 413）= 份超体积或请求有误，可调小 `OCR_ONLINE_SHARD_MAX_MB` / `OCR_ONLINE_SHARD_MAX_PAGES`；`http_429` = 并发超限，满档时自动降到 `degraded`（8 路）；`timeout` = 单份等满 240 秒；`missing_pages` / `bad_json` / `bad_payload` = 端点回了 2xx 但内容不全或不对；`gate_local` = 档位已是 `local`，这一批没有发出。没拿到的页都由本机引擎补识别，识别未中断 |
| 日志 `[online-ocr] online branch failed unexpectedly` | 在线分支抛了未预期异常（代码缺陷、加密 PDF 等） | 该文档已整份回落本机、识别未中断；按同一条日志的堆栈定位 `main.py` 的在线编排（§3.4） |
| 日志 `[online-ocr] online client construction failed unexpectedly` | 在线客户端构造抛错（配置取值在导入时已校验，正常不可达） | 同上：该文档已整份回落本机、请求照常 200；按同一条日志的堆栈定位 `main.py` 的 `_get_online_client` |
| 日志 `remediate page=N raised <异常类名>` | 某一页的复读补救抛了未预期异常（代码缺陷） | 只有这一页交本机多路（§3.5）、其余页不受影响，不记降级；该行不带堆栈与异常消息，按页号查 `remediate_length_page`（§3.4） |
| 日志 `orientation detection raised` / `page orientation: detector raised` | 判页面朝向时本机引擎出错 | 只有这一页按没转处理，补救照常往下走（分条）；看同一时刻引擎有没有别的报错（模型文件、内存） |
| 线上开不了在线识别 | 镜像不含 `online_ocr.py` 或难页补救的四个模块（现网 1.3.0 是 2026-11-06 构建的，不含）；`/home/OCR/.env.ocr` 里开关没置 1 或密钥为空；编排里没挂 `env_file: .env.ocr`；容器出网不通 | 逐条对照 §8.2「在线识别的生产前置项」：按 §8.4 走发布脚本换新镜像（第 C 步会挂上 `.env.ocr`），在 `.env.ocr` 里填开关与密钥后用第 D 步打开，做出网验证 |
| 日志里找不到 `GET /health … 200 OK` | 正常（v1.4.1 起） | 成功的健康探测不进访问日志（`main.py` 的 `_SkipSuccessfulHealthProbe`），失败的照记——`/health` 的访问行一出现就是有事。要确认探测到没到：`docker inspect -f '{{.State.Health.Status}}' water-erp-be-ocr`、系统健康页的识别服务卡片 |

---

## 13. 难页识别回归清单（2026-12-04）

难页补救（§3.5）里的数——去红章的阈值、分条的重叠、五路的分辨率、合并规则、朝向判定的门槛——都是在真实难页上试出来的。
动了下面任何一样，先跑一遍：

- 换识别模型（RapidOCR 的检测 / 分类 / 识别模型，或换引擎）；
- 改识别参数：`OCR_DEFAULT_DPI`、`OCR_MAX_SIDE`，`main.py` 的 `HARD_PASS_DPI` / `HARD_PASS_MAX_PIXELS` / `ORIENTATION_PROBE_*`，
  `page_image.py` 的 `RED_DIFF_THRESHOLD` / `STRIP_OVERLAP`，`page_orientation.py` 的几个门槛，`text_fusion.py` 的 `NEAR` / `WEAK` /
  `STRIP_SAME` / `OVERLAP_WINDOW_PERCENT`，以及 RapidOCR 的配置（`Det.limit_type` 得是 `min`）；
- 开生产在线之前（在线那一侧没法自动跑，见本节末的手工步骤）。

```bash
cd water-erp/services/ocr
# 规则本身（不要识别引擎，约 15 秒）
.venv/bin/python -m unittest test_config test_online_ocr test_main test_page_image test_text_fusion test_page_orientation test_region_rescue test_ocr_quality_check test_dockerfile
# 合成样本（要本机引擎和一套中文字体，约 30 秒）
.venv/bin/python ocr_quality_check.py
# 再加上真实难页（约 1 分钟；清单与页文件放在仓库之外）。现在没有可跑的清单，见下面「真实难页的清单」
.venv/bin/python ocr_quality_check.py --manifest <仓库之外的目录>/manifest.json
```

退出码：0 都不低于钉住的数字；1 有退步（逐条列出来，只列字段名，不列识别内容）；2 环境或清单有问题（缺字体、清单放在仓库里、页文件读不到、引擎起不来）。
两种都走服务里的同一段本机代码（判朝向 → 五路图 → 本机识别 → 合并），屏幕上不打印识别出的内容与参考值。

**合成样本**（入库；脚本自己画，文字全是虚构的，登记机关与行政区划都是 9）：红章压字、横着扫（转 90°）、倒着放（转 180°）、叠灰字。查四件事：

- 角度判对；
- 五路各丢几个字段、合并后丢几个，都不比钉住的数字多；
- 压章的页：原样那一路读得出章名（引擎看得见红章的字），去红章的三路读不出（红章确实去掉了）；原样那一路读不出章名时脚本会明说这一条查不下去了；
- 合并不丢底稿的行。

门槛钉在脚本里（`SEAL_PASSES_LOST` 等），只许更好。2026-12-04：压章的三页各路丢 1/0/0/0/0、合并后丢 1；叠灰字全是 0。

**真实难页的清单**（不入库、不外发）：清单与页文件放在仓库之外，含真实单位信息与人工对照 300–600 DPI 截图抄写的参考值。
清单里每页钉着上一版的三个数：判出的角度、只认一遍认出几个字段、合并后认出几个。
脚本不收放在仓库里的清单。字段怎么比：叫 `code` 的按连续的字母数字比，名字以 `date` 开头的按日期比（月、日前的 0 可有可无），
其余去空白后整串包含才算认出。2026-12-04 在那五页上：只认一遍 22/32，合并后 23/32。

**这一项现在跑不了（2026-12-07）**：2026-12-04 量数用的那一份（五份单页 PDF 与 `manifest.json`，当时放在仓库之外的本机目录）已按用户要求
彻底清除，目录与回收站里都没有了。回归只剩合成样本；本节与 §3.5 里在这五页上量的数字都是当时的实测，改了识别参数之后没法再对这五页复测。
要恢复这一项，得重新挑页、重新抄参考值，照旧放在仓库之外。

换完之后数字比上一版好：把新数字写回脚本里的门槛或清单里的 `baseline`，再提交。

**在线那一侧的手工步骤**（开生产在线之前）。要联网、按页计费，结果带随机性，没法自动跑；**外发哪几页要先经用户同意**——
2026-12-04 的那五页已经清除，没有现成的一组可发；哪几页能发、能不能再发一次，每次都问。

1. 先确认 OCR 与 API 两边都是新版（§8.2「在线识别的生产前置项」）。
2. 对本机服务发 `engine=auto` 的 `/ocr` 请求（PDF、几页难页即可），看日志里 `[online-ocr]` 汇总行的 `remediated=`：
   `upright` / `strips` / `strips_red` 有没有数、对不对；`attention=` 的页数对不对。
3. 看响应 `pages[]`：横着扫的页应是 `remediation: upright` 或 `strips`；用过红通道的页、只认出半页的页、落到本机多路的页带 `attention: true`；
   文字层页与空白页不带 `engine`。
4. 同一批页再发一遍 `engine=local`：不联系在线端点，`engine` 为 `local`，走过在线救回的那些页这时候是本机一遍的结果。
