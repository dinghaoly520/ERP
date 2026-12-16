# 识别服务日志可读性（请求可辨识）设计

- **日期**：2026-12-11
- **状态**：已获用户批准（2026-12-11「认可，设计批准，开始写实施计划」；方案 B 是用户从两条路里选的，「成功的 `/ocr` 访问行也不记」是用户看到现网仍有 `200 OK` 行后提出、经确认修订上午裁定的）
- **背景**：用户看生产识别容器 `docker logs -f water-erp-be-ocr`，提了四个问题——看不出在解析**什么文件**、是**哪个功能**调的、**完成了什么**；也找不出一份文档的汇总行。
  根子有三处：
  - 接口发 PDF 时上传文件名固定写成 `document.pdf`，也不说自己是谁，识别服务**不可能**知道文件与功能；
  - 并发请求的行混在一起，没有任何标识能分辨哪行属于哪个请求（生产实录：同时 4 路在线批次＋1 路知识库批次）；
  - 一个 200 页的请求约 50 行 `httpx`、20 多行 `remediate` 明细，汇总只有 1 行。955 页的文档被接口拆成 5 个独立请求（在线 200 页一批；本机 20 页一批就是 48 个），识别服务里没有「整份」的概念，所以不存在 `pages=955` 那一行。

## 目标与非目标

- **目标**
  1. 每个识别请求一眼看出：谁调的（来源功能）、什么文件（文档名、大小、指纹）、哪一段（页范围与总页数）、怎么识别（在线／本机）。
  2. 每个请求一行完成汇总：在线／本机／空白页数、补救页数、需对照原件页数、产出字数、用时；`grep 识别完成` 一屏看全。
  3. 并发请求分得清：一个请求内的所有行带同一个请求号。
  4. 默认输出量大幅下降；排查时要看得见明细，设 `OCR_LOG_LEVEL=DEBUG` 恢复。
  5. 默认日志里不再出现 `200 OK` 字样（2026-12-11 用户看到现网仍有两类 `200 OK` 行后提出）：成功的 `/ocr` 访问行、调 DeepSeek 的出站请求行都不记；只剩其它路径的成功访问行（如 `/openapi.json`），平时不会出现。
- **非目标**
  - 不动识别逻辑：请求／响应里与识别有关的字段、缓存键、在飞合并、超时、降档都不变。
  - 不在识别服务侧做「整份文档」汇总（每个批次是独立请求，判断不了整份完了没有）。
  - 既有技术明细行（`[online-ocr] batch …`、`remediate …`、启动行、配置回落行）的**措辞不翻译**，只调级别、加请求号前缀。
  - uvicorn 访问行里其它路径的（`/openapi.json` 等）不动；`/health` 的 `busy_detail` 不动。
- **反目标（这样算失败）**
  - 日志里出现页面识别文本、密钥、请求头（既有约束，不能破）。
  - 日志出错影响识别（打日志抛异常不得让请求失败）。
  - 旧接口配新识别服务、或新接口配旧识别服务，任一方报错。

## 三条路（对话里摆过，用户选了乙）

| | 做法 | 取舍 |
|---|---|---|
| 甲 | 只改识别服务：请求号、开始／完成行、降噪 | 出一个镜像；但「来源」只有容器地址、「文件」只有 `document.pdf`——四个问题只解决两个 |
| **乙（选定）** | 甲 ＋ 接口发请求时带两个可选字段：来源功能、文档名 | 四个问题都解决；接口 9 个文件约 17 处调用点要改，两个镜像都要出 |
| 丙 | 乙 ＋ 识别服务按文档指纹记状态、凑满总页数时打「整份完成」 | 有状态、易错（重试、重复、探测请求、多副本）；本轮不做，整份汇总放在接口日志里（见第二节第 5 条） |

## 设计

### 一、识别服务（`services/ocr/`）

**1. 请求号与上下文**（新模块 `reqlog.py`，不放进已经 1084 行的 `main.py`）

- 进程内自增请求号，从 `#0001` 起（4 位；超过 9999 自然变 5 位）。
- `ContextVar` 存当前请求的元信息（请求号、来源、文档名、上传文件名、页范围、方式、开始时刻、是否已打完成行）。
- 过滤器挂在**根 handler** 上（`main.py` 里 `logging.basicConfig` 建的那个）：上下文里有请求号时，给消息加前缀 `[#0183] `。只改 `record.msg`，`record.args` 不动。
  - 挂根 handler 而不是逐个 logger：各模块 logger（`main`／`online_ocr`／`ocr_engine`／`region_rescue`）的记录都经它输出，以后新增的模块自动覆盖。uvicorn 自己的 logger 不经根 handler，访问行不受影响。
  - 本机识别在工作线程里打的进度行（`ocr_images`）不带请求号——上下文不跨线程。这些行降到 DEBUG，且本机识别由 `_ocr_lock` 串行、同一时刻只有一份，不会混淆。
- 日志级别：`OCR_LOG_LEVEL`（`DEBUG`／`INFO`／`WARNING`／`ERROR`，缺省 `INFO`；非法值告警一次并按 `INFO`）。级别是 `DEBUG` 时 `httpx` 恢复 `INFO`，否则 `httpx` 设为 `WARNING`。不加环境变量时行为就是缺省值（生产编排原则「不注入 `OCR_*` 变量」不破）。

**2. 两个新表单字段**（`POST /ocr`，都可省）

- `source`：来源功能，接口传中文标签（见第二节）。`doc_name`：文档显示名。
- 旧调用方不带：来源显示「未注明」，文件显示上传文件名。
- 清洗后再记（`log_safe`）：按 `/` 与 `\` 取最后一段（只留文件名部分）；去掉控制字符、换行、制表符与各类零宽字符（Unicode 类别以 `C` 开头的一律去）；限长——来源 40 字、文档名 80 字，超出截断加 `…`。其余原样记录，与接口日志「默认明文」的口径一致。
- 已验证（识别服务自己的依赖版本 fastapi 0.115.12、python-multipart 0.0.20）：旧端点对多余字段不报错；中文经 multipart 原样到达；制表符也会原样到达，所以清洗是必须的。

**3. 行格式**（全角竖线 `｜` 分隔；一个请求的所有行都以 `[#请求号] ` 开头）

开始（读完上传内容后打）：

```
识别开始｜来源 采购文件审查｜来自 172.19.0.6｜文件 PDF合并.pdf（上传名 document.pdf）｜236.0 MB｜指纹 3f9a1c2e｜范围 1-200｜方式 在线（12 路）
```

- 来源缺省写「未注明」。上传名与文档名相同（直接 curl）时不写括注。
- 范围：请求带 `page_range` 写 `范围 1-200`，否则 `范围 整份`。
- 方式（只读 `_online_health()`，不建在线客户端）：图片 → `本机（图片）`；`engine=local` → `本机（调用方指定）`；在线开关关着 → `本机（在线未启用）`；在线档位已降到本机 → `本机（在线暂不可用）`；否则 → `在线（N 路）`。OpenDataLoader 引擎按 `本机` 显示。
- 指纹 = 上传内容的 SHA-256 前 8 位（放线程池里算，不挡事件循环）。同一份文件的各批次、数页数请求都一样；它与接口识别缓存键（同一段内容的 SHA-256）的前 8 位相同。
- 大小 = 上传内容的字节数换算 MB，一位小数。

完成（PDF）：

```
识别完成｜PDF合并.pdf｜第 1-200 / 955 页｜在线 200 页·本机 0 页·空白 0 页｜复读补救 12 页｜需对照原件 1 页｜41230 字｜164.7 秒
```

- 页段：带 `page_range` 写 `第 a-b / N 页`（N 是原文件总页数）；否则 `共 N 页`。
- 方式页数：只要有页进了识别（在线或本机），三段**恒在一起**写 `在线 X 页·本机 Y 页·空白 Z 页`（本机路径的在线恒为 0）；空白 = 进了识别但最终没有字的页。
- 只在大于 0 时出现的段：`文字层 N 页`（排在方式页数之前）、`复读补救 N 页`、`需对照原件 N 页`。
- 全是文字层的请求（一页都没识别）：`识别完成｜a.pdf｜共 4 页｜文字层 4 页｜8210 字｜0.0 秒`。
- 只数页数（`max_pages=0` 且无页范围）：`识别完成｜PDF合并.pdf｜只数页数｜共 955 页｜0.3 秒`。
- 图片：`识别完成｜签名.png｜图片 1 张｜本机｜356 字｜1.2 秒`。
- 字数 = 响应 `text` 的字符数，不加千位分隔；秒数一位小数，从请求进入算起。

失败：

```
识别失败｜PDF合并.pdf｜范围 1-200｜HTTP 422｜原因 PDF page range extraction failed: …
```

- 业务错误（`HTTPException`）记 WARNING，带状态码与既有中文／英文原因；其它异常记 ERROR 并带堆栈（`logger.exception`）。原因照原样，不打页面文本。
- 处理函数里已经打过「识别完成」的不再打失败。客户端断开（`asyncio.CancelledError`，是 `BaseException`）既不打完成也不打失败，照旧上抛。
- 开始行之前就失败的（如空文件）也打失败行，文件段写「（空文件）」或上传文件名。

**4. 三条路径各在自己结束处打完成行**（统计数字就在手边）

- 原来的 `[online-ocr] engine=… level=… pages=…` 汇总行**不删，降到 DEBUG**（写计划时核实的细化，默认可见的行不受影响）：它带着补救方式的逐项明细（`rich_layout:6,png:1,…`）、档位、在线回空文本的页数等，二十多处用例靠它取数，排障时也有用。默认只看得到完成行；`OCR_LOG_LEVEL=DEBUG` 下两行都在。

- 在线路径 `_recognize_online` 末尾：各计数沿用现有变量（在线／本机／空白／文字层／补救／对照原件／字数）。
- 本机路径 `_ocr_pdf` 末尾：按 `pages` 统计——`source=text-layer` 是文字层；`source=ocr` 且有字是本机；`source=ocr` 且无字是空白。
- `_ocr_image` 末尾；只数页数的两处早返回；OpenDataLoader 路径末尾。
- `[online-ocr] batch shards=…` 批次行保留在 INFO（只多一个请求号前缀）。

**5. 请求内各行的级别**

| 行 | 现在 | 改后 |
|---|---|---|
| `httpx` 的每个 HTTP 请求行 | INFO | 不显示（`httpx` 设 WARNING；DEBUG 时恢复） |
| `remediate page=…` 逐页明细（含 `all steps failed, falling back to local`） | INFO／WARNING | DEBUG |
| `[online-ocr] upload images stripped …` | INFO | DEBUG |
| `Extracted pages a-b from N total pages` | INFO | DEBUG（开始行已有范围） |
| `OCR progress: i/n pages` | INFO | DEBUG |
| `remediate page=… raised …`、`PNG render failed …`、朝向探测抛错 | WARNING | 不变（是缺陷信号） |
| `[online-ocr] batch shards=…`、`[online-ocr] batch failures …` | INFO／WARNING | 不变 |
| 启动行、配置回落行、在线状态行 | 不变 | 不变 |

**6. 收口在端点 `ocr_file`**

置上下文 → 读上传内容、打开始行 → 走原分发逻辑（不动）→ 没打完成行的异常打失败行 → 复位上下文。`request` 参数给缺省值 `None`（用例直接调函数时不传也能跑，「来自」显示 `?`；经 HTTP 进来时 FastAPI 照常注入——已验证）。

**7. 成功的 `/ocr` 访问行也不记**（修订上午「`POST /ocr` 照常打」那句裁定）

- 现网 1.4.1 的过滤器只管 `GET /health` 且 2xx。生产开了在线识别后，日志里还剩两类 `200 OK` 行：
  - `172.19.0.6:… - "POST /ocr HTTP/1.1" 200 OK`——识别请求自己的访问行，上午按裁定留着；
  - `httpx:HTTP Request: POST https://api.deepseek.com/v1/tools/ocr "HTTP/1.1 200 OK"`——识别服务调 DeepSeek 的出站请求，每调一次一行。上午生产还没开在线识别，日志里没有这一类，没进那次裁定。
- 做法：过滤器（现名 `_SkipSuccessfulHealthProbe`，改名成与规则相称的）的条件扩成两类——`GET /health` 且 2xx、`POST /ocr` 且 2xx 都不记；其余照记。
- 为什么现在可以不记：本设计里每个成功的请求都有一行「识别完成」，访问行只是重复。处理函数里失败的有一行「识别失败」；没进处理函数就失败的（参数错 422、文件太大 413）靠访问行——那些不是 2xx，照记。信息不丢。
- 出站请求行按第 5 条的级别表降到 DEBUG（`httpx` 设 WARNING）；失败由 `[online-ocr] batch failures …` 告警行报，不受影响。

**8. 版本与打包**

- 版本 1.4.1 → 1.4.2。两份编排的默认标签、Dockerfile 头注释同步（`test_dockerfile.ImageVersionTest` 守着）。
- `reqlog.py` 加进 Dockerfile 的逐文件 COPY（`test_dockerfile` 守着）。

### 二、接口（`apps/api`）

**1. 请求构造**（`local-ai/ocr.service.ts`）

- `ocrPdf(buffer, maxPages?, onProgress?, options?)` 的 `options` 从 `{ engine?: 'local' }` 扩成 `{ engine?: 'local'; source?: string; docName?: string }`；`ocrImage(buffer, mimeType, filename, options?)` 同（图片的 `doc_name` 缺省取它本来就传的上传文件名）。
- 发往识别服务的每个 `/ocr` 请求（单批、分批、数页数、图片）在带了时追加两个文本字段 `source`、`doc_name`。上传的文件名仍是 `document.pdf`（整文件上传体复用，不动）。
- 这两个字段不进缓存键、不进在飞合并键。

**2. 来源标签的唯一登记处**（新文件 `local-ai/ocr-sources.ts`）

| 键 | 标签 | 调用点 |
|---|---|---|
| `knowledgeParse` | 知识库解析 | `knowledge/queues/knowledge-parse.processor.ts`（已带 `engine: 'local'`） |
| `tenderReview` | 采购文件审查 | `tender-review/tender-review.controller.ts` `uploadDocument` |
| `pmiAttachment` | 项目附件解析 | `project-management.service.ts` 的 `extractFileText`、`extractFileTextWithOcr`、`readAttachmentText` |
| `historyImport` | 历史项目导入 | `project-management.service.ts` 的 `extractImportText` |
| `aiBidTender` | AI 辅助评标·采购文件 | `ai-bid-analysis/queues/tender.processor.ts` → `processFile` |
| `aiBidBidder` | AI 辅助评标·投标文件 | `ai-bid-analysis/queues/bidder.processor.ts` 两处 → `processFile` |
| `scoreStandard` | 评分标准编制 | `local-ai/tender-text.service.ts` → `processFile` |
| `expertFile` | 专家库文件分析 | `expert/expert-admin.service.ts` `readAssetText` → `processFile` |
| `expertIntake` | 专家证件识别录入 | `expert/expert-admin.service.ts` `ocrIntake` → `ocrImage` |
| `expertMemo` | 专家手写备忘识别 | `expert/expert-memo.service.ts` → `ocrImage` |
| `tenderWriteImport` | 招标文件编写·导入识别 | `tender-write/import-autofill.file-parser.ts` |

- 文档名不用调用方另传：解析器入口（`parse`／`parseWithOcr`／`parseImage`）把已有的 `fileName` 参数当作 `doc_name`；直接调识别服务的调用点（`file-processor.ts`、`import-autofill.file-parser.ts`、专家库两处）传自己手里的文件名。
- **投标文件要另给显示名**：`bidder.processor.ts` 交给 `processFile` 的文件名是写死的 `technical.pdf`／`business.pdf`（只用来看扩展名），各家标书会同名。那两处传 `docName` = `供应商名称·技术标`、`供应商名称·商务标`（`bidderResult.bidSupplier.supplierName` 已在手边，不用另查）。
- 透传链：`DocumentParserService.parse(…, options)` 与 `parseWithOcr(…, options)` 的 `ParseOptions` 加 `source?`，内部三处 `ocrPdf` 与一处 `ocrImage` 原样转交；`processFile(ocrService, buffer, fileName, maxPages?, opts?)` 与 `fillSparsePages(ocrService, buffer, pages, maxPages, opts?)` 加可选末参 `opts: { source?: string; docName?: string }`，内部的 `ocrPdf`／`ocrImage` 调用原样转交（`fileName` 仍只用来判扩展名）。

**3. 守卫**（读源码用例，jest）：`.ocrPdf(`／`.ocrImage(`／`.parseWithOcr(`／`documentParser.parse(`／`processFile(`／`fillSparsePages(` 的调用点，按**接收者无关**的写法搜（上面三处专家库调用当初就是按 `ocrService.` 搜漏的），除解析器与文件处理器的内部转交、识别服务自身外，必须带 `source`。以后新增调识别的入口忘了带，用例红。

**4. 接口日志**（我加的一处，请认可）

- `ocrPdfUncached` 单批与分批两条路径合流处打一行整份汇总：`OCR 整份完成: [采购文件审查] PDF合并.pdf · 955 页 · 5 批 · 412300 字 · 285.2s`（缓存命中、在飞合并的跟随者不打）。这是「一份文档识别完了没有」唯一判得准的地方——批循环在接口手里。
- 既有 `Batch OCR: PDF has 955 pages, will process … in 5 batches (mode online, pool 12)` 行开头带上 `[来源] 文件名`；单批路径的 `OCR request: …`／`OCR complete: …` 同样带上。

### 三、兼容与发布

- 任意顺序升级。旧接口配新识别服务：来源显示「未注明」、文件显示 `document.pdf`。新接口配旧识别服务：两个字段被忽略（已验证）。
- 出包：识别服务 1.4.2 走现有简道（打包机 `~/桌面/部署/ocr.sh` → 生产 `bash ocr.sh`）；接口随下一次接口发版。

### 四、文档

- `services/ocr/ARCHITECTURE.md`：`/ocr` 参数表加两个字段；新增「日志」一节（行格式、级别、`OCR_LOG_LEVEL`、怎么查）；变更摘要与排障表里「成功健康探测不记」那条扩成「成功的健康探测与成功的 `/ocr` 请求都不记访问行」；排障表再加两行（找一份文档的各批、恢复明细）。
- `services/ocr/.env.example`：加 `OCR_LOG_LEVEL`。
- `CLAUDE.md` 识别服务那段拟补一句（经你批准后用 Bash 改）：**日志口径（2026-12-11）**：识别服务每个 `/ocr` 请求一行 `识别开始｜来源 …｜文件 …｜范围 …｜方式 …`、一行 `识别完成｜…｜在线 X 页·本机 Y 页·空白 Z 页｜… 字｜… 秒`，请求内的行都带同一请求号；`httpx`、逐页补救、本机进度明细降到 DEBUG（`OCR_LOG_LEVEL=DEBUG` 恢复）。接口发请求带 `source`（功能标签，唯一登记处 `local-ai/ocr-sources.ts`）与 `doc_name`——**新增调识别的入口必须带 `source`**（守卫用例钉住）。

## 改完的样子（140 页扫描件，直接 curl）

```
INFO:main:[#0182] 识别开始｜来源 未注明｜来自 127.0.0.1｜文件 ocrtest.pdf｜12.3 MB｜指纹 3f9a1c2e｜范围 整份｜方式 在线（12 路）
INFO:online_ocr:[#0182] [online-ocr] batch shards=1(在线份数) pages=140 failed=0 degrade=none level=full elapsed=20.7s
INFO:main:[#0182] 识别完成｜ocrtest.pdf｜共 140 页｜在线 140 页·本机 0 页·空白 0 页｜复读补救 9 页｜41230 字｜47.2 秒
```

现在是 47 行，里面有约 50 行 `httpx` 的 `200 OK` 和 1 行访问行的 `200 OK`。知识库解析的 20 页一批：

```
INFO:main:[#0180] 识别开始｜来源 知识库解析｜来自 172.19.0.5｜文件 某某采购文件.pdf（上传名 document.pdf）｜236.0 MB｜指纹 3f9a1c2e｜范围 161-180｜方式 本机（调用方指定）
INFO:main:[#0180] 识别完成｜某某采购文件.pdf｜第 161-180 / 191 页｜在线 0 页·本机 20 页·空白 0 页｜31020 字｜14.3 秒
```

一个没进处理函数就被拒的请求（参数错）只有访问行，照记：

```
INFO:     127.0.0.1:40582 - "POST /ocr HTTP/1.1" 422 Unprocessable Entity
```

## 验证

- 识别服务单测全量（`services/ocr` 下 `.venv/bin/python -m unittest discover`），新增：请求号自增与前缀（请求内的行都带、请求外的不带）；各路径开始／完成行逐段；失败行；两个新字段的解析与清洗（路径、控制字符、限长）；指纹；缺省级别下 `httpx`／逐页补救／进度／剥离行不出现、`OCR_LOG_LEVEL=DEBUG` 下出现；完成行各计数与原汇总行一致（原断言汇总行的用例改解析新行）；访问行规则表加上 `POST /ocr`（成功不记、4xx／5xx 记），起真 uvicorn 的那条用例同步；日志里没有页面文本与密钥（既有用例不变）。
- 接口单测：`ocr.service.spec.ts`（四个发请求的路径带不带两个字段、整份汇总行、缓存键不变）、`document-parser.service.spec.ts`（透传）、守卫用例。
- `pnpm verify` 全绿。
- 本机真容器：起 1.4.2 镜像，用开发链的接口分别送一份扫描件（采购文件审查）与一份知识库文件，`docker logs` 目视上面两种样子；`OCR_LOG_LEVEL=DEBUG` 下明细回来。

## 我替你做的决定（请过目）

1. 分隔符用全角竖线 `｜`，字段顺序如上；请求号 4 位。
2. 明细默认隐藏、一个环境变量 `OCR_LOG_LEVEL` 恢复；`upload images stripped` 也降 DEBUG（剥离本身有用例钉着，日志只是排查线索）。
3. 异常类的逐页行（`raised`、`PNG render failed`）保持 WARNING——是缺陷信号，量也小。
4. 文档名原样记录，不对手机号／身份证号打码（接口日志默认明文是既有裁定）。
5. 既有英文技术行不翻译。
6. 接口日志加一行整份汇总。
7. **成功的 `/ocr` 访问行也不记**，失败的与其余路径的照记。这修订了上午「`POST /ocr` 照常打」那句裁定——当时访问行是一个请求唯一的痕迹，现在「识别完成」行接替了它（第一节第 7 条）。
8. 投标文件的文档名显示成「供应商名称·技术标／商务标」（那两处原本是写死的 `technical.pdf`／`business.pdf`，各家同名）。
9. 来源标签 11 个，名单见第二节第 2 条的表；专家库三个入口各给各的标签（文件分析、证件识别录入、手写备忘识别），项目附件的三个取文方法并成一个标签。

## 留给实施者

- `reqlog.py` 的内部结构（数据类、函数命名）；测试里解析完成行的辅助函数怎么写、怎么捕获根 handler 的输出。
- `ocr.service.ts` 内部几个私有方法的签名怎么改（只要四个发请求的路径都能拿到 `source`／`docName`）。
- 既有用例随级别调整的具体改法。原则：断言明细行的改成 DEBUG 级捕获，断言汇总行的改成解析新完成行；不改被断言的措辞。
