# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**智慧水发·蜀水云采 ERP 系统** — a Chinese-language procurement and bidding ERP system for Sichuan Water Development Group（四川省水利发展集团有限公司）. It covers bid/project lifecycle, supplier lifecycle, expert evaluation/scoring, AI-assisted review, announcements/notifications, file uploads

The active codebase is the pnpm workspace in `water-erp/`.

> `AGENTS.md` is stale — it documents an old port layout and is missing `bid-portal`. This `CLAUDE.md` is the source of truth. `water-erp/ACCOUNTS.md` lists seed accounts grouped by portal. `water-erp/.impeccable.md` defines the design system.

## Monorepo Structure

Run workspace commands from `water-erp/`.

### Portal Map

| App | Directory | Tech | Port | Description |
|-----|-----------|------|------|-------------|
| **API** | `apps/api` | NestJS 11 + Prisma | 4001 | REST API backend; Swagger at `/api/docs` |
| **信息门户** | `apps/public-portal` | Next.js 16 App Router | 3002 | Public landing page, announcements, policies, login entry for all roles |
| **供应商门户** | `apps/supplier-portal-next` | Next.js 16 App Router | 3004 | Supplier self-service — registration 2.0（六部分向导）, bidding（dual-v2 双信封）, 证书与U盾, qualifications, profile |
| **采购管理工作台** | `apps/web` | Next.js 16 App Router | 3005 | Admin/internal staff — announcements, supplier management, expert admin |
| **专家门户** | `apps/expert-portal` | Next.js 16 App Router | 3006 | Bid expert workstation — project review, identity verification, scoring, reports |
| **开评标管理端** | `apps/bid-portal` | Next.js 16 App Router | 3007 | **开标+评标全过程执行终端（现场）**：开标任务板 + 开标大厅（组建会话/解密/唱标/异议/监督视图）+ 评标管理（启动评标/评分矩阵/生成结果/异议裁决/澄清答疑）+ 评标签字包（打印·手写签字·回传登记）+ 评标回流包。评标前准备与评标后归档归 :3005 |
| **水叮当助手** | `apps/assistant` | Next.js 16 App Router | 3008 | AI assistant chatbot — public, no login required |
| **大屏** | `apps/bigscreen` | Next.js 16 | 3010 | Data-viz big-screen dashboard. Started by `pnpm dev` (one of 9 apps); can also run standalone via `pnpm dev:bigscreen`. Port defined in `packages/config/ports.ts` (with `mobile: 3011`). |
| **移动驾驶舱** | `apps/mobile-portal` | Next.js 16 App Router | 3011 | :3005 驾驶舱三页（数据库/台账/进展）的**手机端只读门户**（2026-10-13）。cgzxui 视觉体系、底部 Tab 导航、Modal 下钻改底部弹层；登录=**手机号+短信验证码（2026-11-23 用户裁定，取代原 admin 账号密码登录）**——白名单硬编码于 auth.service：`19981208777`→王华董事长、`13882199205`→张宏董事长（短信码，scene=mobile_login，融易达投递；SMS_DEBUG_BYPASS=true 时 dev 万能码 123456）、`13368360619`→系统管理员（双通道：固定密码 123456 + 亦可收短信——**短信链路测试一律走此号，勿向董事长手机发测试短信**）；名单外报「无法接收短信验证码」。账号 username=手机号、role=admin、find-or-create（username 复合唯一按 [username,admin] 收窄，seed 重灌后下次登录自愈），会话与 :3005 web 登录同构（rotatePortalSession+token_web cookie）；proxy 闸 `username` 白名单=admin+三手机号（不验签仅路由决策、API 侧照常验签；名单外踢回 `/login?denied=1` 带 redirect 链）+ 登录后 role 兜底清会话；会话复用 `token_web` 命名空间（`X-Portal: web` + `X-Web-Token`，后端零代码改动）；不在 `urls.ts` 角色路由表内，直接访问 `http://<host>:3011`。spec：`docs/superpowers/specs/2026-10-13-mobile-portal-3011-design.md` 2026-10-22 创新版：今日要报(AI)/指标环比箭头/Tab 角标/水叮当第四 Tab(复用 assistant 大脑·工具公司口径收口+cockpit 工具)/一键转发/未来14天关键节点/公司龙虎榜——spec docs/superpowers/specs/2026-10-22-mobile-3011-leader-cockpit-innovation-design.md 2026-11-03 领导视角升级（plans/2026-11-03-mobile-3011-leader-cockpit-upgrade.md）：修复 --neu-* 令牌失效/台账汇总同参（abnormalOnly 后端参数）/死数字断桥（MetricCard 可点·异常卡→台账异常筛选·URL 预置 ?abnormal|status|q|focusPmi）；brief 区间随页面；台账↔进展弹层互跳（focusPmi 桥）；通知铃铛+待办弹层、资源告警卡、质效卡、开评标进行时卡（30s 轮询 usePolling）；数字 count-up/图表入场动画；风险行一键转发（允许转发类，仍无写操作）；角标/铃铛 60s 轮询 2026-11-03b 水叮当表下真图+按需出卡（chat-cards-follow-question spec）：图卡自包含 data（五类 SVG 手写渲染 pie/bar/hbar/line/grouped_bar）、cockpit stages/savings 补 viz（savings 配 columns 隐藏数值键——展示列是格式化字符串裸引 NaN）、卡片规则闸（card-gate.ts：metric/viz 表保留、无 viz 小表行≤3 键≤2 丢弃数字进正文、删正常路径强制补挂 global_overview）、第二轮 TOOL_CALL 泄漏禁令+重试网 2026-11-04 回答跟随提问收口：非数据类问题（问候/概念/法规/写作）按提示词直答放行——无卡、不走兜底；直答含「系统数据式断言」（系统/平台/共有等措辞+数字，looksLikeDataClaim）才视为未查先答走 global_overview 兜底（勿裸配「数字+单位」——法定三家/延期天数会误杀）；铁律改「数据陈述必须有依据」、删「不确定就调 global_overview」「每次回答调用工具」「优先统计类」三令 2026-11-25 鸿蒙壳应用：`apps/mobile-harmony/`（独立 DevEco Studio 工程，ArkWeb WebView 壳载入 :3011 网页转 App——登录态=cookie 持久化免改后端；URL 常量在 entry ets/pages/Index.ets 顶部 APP_URL，cookie 持久化/返回键站内后退/离线重试层/UA 壳标记/三层防白闪已内建，上架要点见该目录 README） |

### Shared Packages

| Package | Purpose |
|---------|---------|
| `packages/config` | Port definitions (`ports.ts`), role→portal routing (`urls.ts`), error page for browser navigations (`error-page.ts`: `wantsHtmlPage` / `renderErrorPage`) — `@water-erp/config` |
| `packages/shared` | Domain types, status labels/maps, stage colors, brand constants — `@water-erp/shared`（纯类型/常量，勿放 DOM/浏览器代码） |
| `packages/ukey` | 供应商 CA U盾适配层（SM2/SM4/SM3 封装、`MockUKeyAdapter`、`DualEnvelope`/`SealedFields` 类型与 `canonicalEnvelopeHash`）——双信封投标加密与开标解密前后端共用，浏览器与 Node 同源可跑 — `@water-erp/ukey` |
| `packages/client` | 前端 API 客户端（`createApiClient`/`api`/`ApiError`——按 portal 的鉴权头与错误归一，五门户 `lib/api/*` 底座）——**dist 消费且 dist 不入库**：改 src 后必须 `--filter @water-erp/client build`（CI validate 构建链已含） — `@water-erp/client` |

> **无共享组件包**：旧文曾记载 `packages/ui`（`@water-erp/ui`），2026-10-16 核实不存在、全库零引用（`packages/` 下仅 client/config/shared/ukey 四包）——workbench 组件与门户工具在各门户 `src/components`/`src/lib` 本地维护。

Infrastructure in `water-erp/docker-compose.yml`: PostgreSQL 16 (`localhost:5432`), Redis 7 (`localhost:6380→6379`), MinIO (`localhost:9000`, console `localhost:9001`).

**Auxiliary service:** `water-erp/services/ocr/` is a standalone Python (FastAPI + uvicorn) OCR microservice, **dev 链 `dev-supervise.sh` 守护实例 `:8110`（2026-11-04 自 procurement 接管；2026-11-16 PM2 退役收编 `pnpm dev`，崩溃 5s 守护重启，watchdog 自杀语义保留）**——procurement 项目已停用（其 :8100/:8003 宿主职责由本链接管）。`start.sh` 支持 `OCR_PORT`/`OCR_HOST` 参数化，venv 就绪含 requirements 新旧检查；细粒度配置面（`OCR_NUM_WORKERS`/`OCR_INTRA_THREADS`/`OCR_CHUNK_PAGES`/`OCR_DEFAULT_DPI` 等，线程铁律 WORKERS×INTRA≤核预算，见 `services/ocr/.env.example`）；文字层快速路径（数字原生 PDF 免 OCR，实测 450×）。API 侧 `local-ai/OcrService` env（2026-11-06 裁定推翻 11-05 零配置面；2026-12-01 起 = 地址 1 项 + 整数旋钮 13 项，全带默认）：`OCR_SERVICE_URL=:8110` + 本机档 8 项（`OCR_BATCH_PAGES=40`/`OCR_BATCH_TIMEOUT_MS=300000` 等批次/超时/重试/分批阈值/缓存）+ 在线档 5 项（`OCR_ONLINE_BATCH_PAGES=200`/`OCR_ONLINE_BATCH_CONCURRENCY=12`/`OCR_ONLINE_BATCH_TIMEOUT_MS=900000`/`OCR_ONLINE_MAX_INFLIGHT_MB=1000`/`OCR_MODE_PROBE_TTL_MS=60000`），dpi 不上送走服务端 `OCR_DEFAULT_DPI` 单一权威，Redis 结果缓存（内容哈希键 `ocr:v3:{scope}:{engine}:…`（2026-12-04 升版，与旧版无逐页来源结果隔离；接口与 OCR 须同步升级） **按引擎分桶**——响应顶层 `engine` 是缓存路由键，整文件结果任一批在线即落在线桶；故障不阻断）。**在线识别（2026-12-01 落地，缺省关闭）**：开了之后 PDF 里要走 OCR 的页重建成新子 PDF 交 DeepSeek 专用 OCR 端点 `/v1/tools/ocr`（不是对话模型）——上传内容不带原文档的元数据与文档级内嵌文件；页面注释按白名单保留（只留表单字段与页面上有可见笔迹的类型），链接、便签、页面级文件附件、多媒体类注释、批注文字与批注人、表单字段上的动作都不外发；不显示的注释与字段（注释标志 `/F` 带 Invisible、Hidden、NoView 任一位，或属于图层 `/OC` 的）整条不带——字段标志 `/Ff` 里没有隐藏位，值 2 是必填，别当隐藏处理；签名域的签名值 `/V`（签署人、时间、证书）换成**空签名字典**（直接置 null，MuPDF 会丢开签章外观另画一个 SIGN）、种子值与缺省值不带；表单字典只留显示所需的六个键（`Fields`/`DR`/`DA`/`NeedAppearances`/`Q`/`SigFlags`，`XFA` 不带）；**重建不得改动调用方的源文档**——PyMuPDF 1.28.2 的 `insert_pdf` 会把间接表单字典的 `Fields` 清空（同一份源文档第二次重建起丢全部表单字段），`build_upload_pdf` 每次追加前抄下、追加后写回，新加上传点一律经它重建、不要自己 `insert_pdf`；字段类型读不出来时上抛=整份落本机（不外发）；**图片流内部的附属信息也不外发（2026-12-02）**：JPEG（`/DCTDecode`）只留 JFIF、ICC_PROFILE、Adobe 三个 APP 段并截到第一个 EOI，JPEG 2000 容器只留签名/`ftyp`/`jp2h`/`jp2c`（图片头里六个解码要用的子盒子）——按字节删、不重新编码；`update_stream` 会删掉 `/Filter` 与 `/DecodeParms`，写回后必须补（只有去掉包装层时才重排，`/DecodeParms` 按位置取），否则图片全花；像素核对只对语料里见不到的结构做（渐进式、算术编码、多张扫描、一张帧头都没有、没有 EOI、JPEG 2000 容器——解码前先按图片头判大小、超限不解码），读不出、解不开、对不上、Flate 以外的包装层、`/Filter` 带间接引用记号同样上抛；逐个对象号扫时**先判是不是流、再读键**（子 PDF 里有指向空对象的空号，读键会抛，本机语料 4 份有）；`xref_get_key` 给数组值时名字之间没有空格（`[/FlateDecode/DCTDecode]`），按空白切会把包装的 JPEG 当成不是 JPEG 放过去。码流里的注释标记、图片字典上的键、ICC 的描述性标签没有做（语料佐证在案）；改这段先看 `services/ocr/test_online_ocr.py` 的 `UploadImageStreamTest`/`JpegStripTest`/`Jpeg2000StripTest`。保存时回收无主对象（改分片或注释处理先看 `services/ocr/test_main.py` 里按上传原始字节断言的回归闸）；文字层可信的页照旧走快速路径，单页图片与 `engine=local` 请求恒走本机——**知识库解析恒传 `engine=local`**（用户裁定）。配置全在 `services/ocr/.env`、**不加界面**（用户裁定「和其他服务一致」）：`OCR_ONLINE_ENABLED=1` + `DEEPSEEK_API_KEY` + `DEEPSEEK_OCR_URL`（须 https，否则按未启用并在启动日志告警）；dev 改后须重启 OCR 进程才生效（`pnpm dev:ocr` 对已在跑的实例不重载——直接结束 :8110 的 uvicorn，守护器 5 秒拉起）；生产容器不读该文件——生产是 /root/ocr 下 compose 单独项目，开关与密钥放该目录 `.env.ocr`（600）、编排 `env_file` 挂载（发布脚本 `water-erp/scripts/release/23-be-deploy-ocr.sh` 换镜像时自动建与挂），且须重建含 `online_ocr.py` 的镜像。服务端档位：full 12 路 → 回 429 降 degraded 8 路 → **连续两个请求**不可用转 local（一次请求内只记一次不可用）；冷却 5 分钟且进程内无在飞在线请求时自动升一档，升档失败冷却翻倍、封顶 20 分钟。API 每 60 秒读 `/health.online` 分档（`enabled && concurrency>0` 才算在线档；探测失败只缓存 5 秒并告警）：在线档 200 页/批 · 12 并发 · 在飞请求体预算 1000 MB/进程，本机档沿用 40 页串行。健康页 OCR 卡片副行回答「扫描件由谁识别」（本机识别／在线识别 · N 路并发／在线识别 · 已降至 N 路并发／在线识别暂不可用，已转本机识别）。**开关要等 OCR 与 API 两边都是新版之后再开**（旧版 API 不带 `engine=local`、单批超时对不上在线分支的耗时）；启用生产前先过 `services/ocr/ARCHITECTURE.md` §8.2 的未验证项。**难页识别四层做法（2026-12-04，红章压字/横置证书）**：①在线补救链加「转正、上下分条、红通道重发」（`region_rescue.py`/`page_orientation.py`/`page_image.py`，不带原图元数据；在线回空文本但本机认出字的页亦并入补救；分条拼接 `merge_strip_texts` 去空行单调对齐、无锚定行按重叠带预算封顶防删重复表行；每请求补救预算 `OCR_RESCUE_DEADLINE_S` 默认 360s/0 不限；实验 28/32 字段）；②落到本机的难页（含无 notes 朝向时先本机判朝向）跑五路本机识别再保守合并（高分图 900 万像素上限、图像处理与 `fuse_lines` 走 executor；`text_fusion.py` 只添有旁证的行或校验位正确且非身份证号形状的统一社会信用代码，不动底稿；23/32 字段，纯本机模式无难页信号仍单路）；③逐页带来源（`pages[]` 可选 `engine`/`remediation`/`attention`；`OcrService` 与混排稀疏页透传；采购文件随 `tenderPages` 存，各家标书经行锁事务 `SELECT … FOR UPDATE` 合并进 `aiProvenance.ocr.bidders[id]`——金仓 `jsonb_set` 缺中间键静默无操作故不用，无标记且无旧条目时不开事务并顺手摘掉已删家旧条目；`ai-bid-analysis/utils/ocr-attention.ts` 统一出字，:3007 进度卡、:3006 辅助评标面板与跨供应商对比层（仅列别家）、报告 DOCX「九、识别说明」仅在有标记页时展示并引导「请对照原件核对」）；④回归清单 `services/ocr/ocr_quality_check.py`（合成样本入库，改识别参数/换模型/开生产在线前跑；**真实难页清单已不存在**——2026-12-04 放在仓库外的那份五页清单 2026-12-07 已按用户要求彻底清除，前文 28/32、23/32 是当时的实测、没法复测，现在只跑合成样本，`--manifest` 仍可接仓库外另备的清单）。`services/ocr/Dockerfile` 逐个文件 COPY，新增本地模块须同步加入（`test_dockerfile.py` 守卫），生产须重建 OCR 镜像。生产部署 Docker（麒麟 x86_64，8 核；现网识别容器限额实测 8 核、线程预算 2×3，见 services/ocr/ARCHITECTURE.md §8.4；无 GPU）。架构文档 `services/ocr/ARCHITECTURE.md`。

## Portal Descriptions

### 信息门户 (`public-portal`, :3002)

The public-facing landing page. Features a hero banner with water-themed imagery, announcement carousel (bid notices, winner announcements, policies, platform news), and login/register modals. After login, redirects users to their role-specific portal via `portalURL()`. Also provides entry cards for all other portals.

**Access:** Open to public. No login required for browsing.  
**Login:** Uses `X-Portal: public` header.  
**Target audience:** All users — login entry point for the entire system.


**Migration note (2026-08-25):** fully rewritten from Vue 3 to Next.js 16 + React 19 + Tailwind v4 (same stack as all other portals); the old `apps/supplier-portal` Vue directory has been deleted.

Self-service portal for suppliers. Supports registration (with enterprise info + qualification uploads), browsing bid opportunities, submitting encrypted bids, viewing bid progress, managing company profile/contacts/qualifications, and requesting change approvals.

**Tech:** Next.js 16 App Router + React 19 + Tailwind v4（视图类名沿用迁移时的 sp-*/reg-* 体系，样式在 globals.css + `src/styles/pages/*.css` 分组）。**登录用户名 = 统一社会信用代码（机构代码）**——注册/临时注册/Excel 导入三处后端强制，`organizationCode` 仅作冗余同步存储。  

> **正式注册六步与必填材料（2026-12-09 ～ 12-10 用户裁定，spec `water-erp/docs/superpowers/specs/2026-12-10-supplier-registration-materials-hardening-design.md`）**：`/register` 向导 = 身份与账号 → 企业与业务 → 联系人 → 资质与履历 → **企业信用** → 确认提交。必填口径：国别/行政区域/详细地址、联系人六项全必填；企业简介 trim 后不少于 50 字（2026-12-14 全链同尺——转正/补正（提供了就卡）/资料变更新值同限、在审转正记录按提交时点豁免（裁定前提交的审批不卡）、存量不追溯）；**业绩 ≥2 项且全字段必填**，证明材料含**合同首页/目录页/盖章签字页**三张必传页（`proofFiles[].kind`=contract_first/toc/sign，文件名带页别前缀）+ **银行汇款凭证/发票 ≥1 份**（kind=payment）；**企业信用**必传 信用中国截图/纳税证明/社保缴纳证明 + 必填**社保参保人数**（`Supplier.socialInsuranceHeadcount`，Int 列；注册 DTO 必填、补正 DTO 可选、资料变更走白名单并在提交/审批两处校验正整数），选传 失信及严重违法查询截图/无重大违法承诺书——**信用材料随资质行落库（type=材料名，与法定代表人身份证同款轨，不建新表）**，必传三样进门户删除保护清单。资质区**软提醒不拦截**（仅营业执照时提交前确认）。资质类型词表 `QUAL_TYPE_OPTIONS` 单源 34 类，下拉可搜索并按所选国民经济行业把相关类型顶前标「推荐」（`qualTypeSelectOptions`，仅排序不裁剪）。注册上传口限流 `POST /upload/registration` 提到每分钟 40 次（一次完整注册最少 14 个文件，原 10 次会撞）。:3005 注册审批有独立「企业信用」节（参保人数与材料从资质证照拆出）。**接口与 :3004/:3005 须同批部署**（新门户配旧接口人数被 whitelist 静默剥掉；旧门户配新接口注册 400）。**转为正式供应商必须提供完整数据（2026-12-10 用户裁定）**：向导实现抽成共用组件 `components/registration/registration-wizard.tsx`（`RegistrationWizard({ mode })`），`/register` 注册模式六步、`/convert` 转正模式五步（去掉身份与账号，**内部步骤序号不变、只是不显示**——校验与面板不用各写一套；起底复用补正回填映射、企业名称只读、上传走登录态口、草稿另用 `convert:<userId>` 键、选了「继续填写」就不起底）；工作台三个转正入口跳 `/convert`，旧转正弹窗已删。后端 `convert-to-regular.util.ts` 提交与审批同一把尺（`schemaVersion:2` 按完整口径逐项校验、校验幂等；查重自排除；材料文件须本账号上传 `CONVERT_FILE_NOT_OWNED`），审批通过六步资料**整体落地**（联系人/资质/银行账户整体替换、业绩新增）；无版本号的旧弹窗时期记录提交一律拒、**在审的照旧可批**。:3005 资料分节抽成共用 `registration-material-sections.tsx`，转正行「查看资料」映射成同一形状走同一份（待审变更列表接口是 2026-10 密评裁定的**审批场景明文出口**，分节里 PII 显示明文属既定口径）。同日裁定：**存量供应商不补**、**在审的注册申请不用管**。**全链路核验后的三条裁定（2026-12-10）**：①**业绩变更「新增按注册口径、存量不强制」**——:3004 变更编辑器换成注册同款页位，新增业绩全字段必填 + 合同首页/目录页/盖章签字页 + 银行汇款凭证或发票，存量行不强制补；提交后总数不少于 2 项（原有不足 2 项的不强制补、但不能再减少）；接口侧提交（门户与直连两条路由）和审批共用一把尺（`supplier/performance-change-rules.util.ts`）——审批时「存量」取变更记录的原值快照，没有快照的老记录只做最小校验；业绩行的拆合前端只有一份（`lib/performance-proof-files.ts`，注册/补正/转正/变更编辑器共用）。②**同一字段的待审变更不许重复提交**——两条提交路由（门户 `/supplier-portal/change-requests`、直连 `/supplier/:id/change-requests`）共用 `assertNoPendingChange`（400 `DUPLICATE_PENDING_CHANGE`，闸在两个服务方法里、落库之前；此前只有直连路由有，门户可以重复提交）。③**字段叫法以注册向导为准**（公司体制类型/法人姓名/企业注册成立日期/联系电话/部门职务…）：:3004 与 :3005 各有读源码用例逐字守（`profile-field-vocabulary` / `supplier-field-vocabulary`），后端的变更字段名表、补正差异、资料完整度统计同口径——**新加展示面照这套叫法写**；资质类型名「法定代表人身份证」、协议与招标文书正文、国资监管指标名、Excel 导入模板列名不在范围。  

> **资格条件条款流·拟参与两阶段（2026-12-11，spec `water-erp/docs/superpowers/specs/2026-12-11-qualification-clause-flow-design.md`）**：项目机会「拟参与」先过原「确认参与意向」提示窗，「确认参与」后 `GET /api/supplier-portal/bid-projects/:id/qualification-clauses` 读**当前有效采购公告**的条款确认稿（解析复用 `resolveOwnAnnouncement`，与项目机会读公告同源、撞号安全；空集=走现状直调，存量公告/邀请制/信息发布中心直发不受影响；**读端点 404/405〔门户先于接口上线〕同样按空集放行、不弹提示**）。有条款集进第二窗逐条勾选——`POST …/qualification-clauses/check`（`@Throttle` 3/min）的 AI 检验只作提示：**仅「不符合」标红、仍可勾选继续**；模型不可用或回的不合格不报错、照常回 `degraded:true`（无红标，可「重新检验」），降级不免勾选。全部勾选后 `confirm-intent` 带 `clauseAcks:[{clauseId,checked,aiStatus?}]`，公告带条款集时硬闸：不带 400 `CLAUSE_ACK_REQUIRED`／漏条或含未勾 400 `CLAUSE_ACK_INCOMPLETE`／编号不属该集 400 `CLAUSE_ACK_MISMATCH`（排在黑名单/阶段/截标业务闸之后）；通过后 `SupplierIntentClauseAck` 逐条留痕（正文取服务端条款集、带勾选时刻与 IP，与意向同一事务）——留痕有意不挂意向外键：取消意向后保留，重新确认须重新勾选并另落一行；**意向已在的重复确认不要求勾选**（带了就须合法、另落一行）。条款表与留痕表均已登记 `seed.ts` 的 `ALL_TABLES`（留痕无外键、级联清不到，漏登记重灌种子不清）。**部署：迁移先行、接口先于两门户**；e2e 见 `test/supplier.e2e-spec.ts`「资格条款链路」。

**Access:** Requires login as `supplier` role.  
**Login cookie:** `token_supplier`.  
**Target audience:** Registered suppliers and new suppliers registering.

### 采购管理工作台 (`web`, :3005)

The admin/internal staff management console for procurement users (login roles `staff`/`leader`; the legacy `procurement_staff` ghost account was removed 2026-08-20). **公司级数据隔离（2026-08-20）**：数据库/台账/进度/公告管理端按登录人公司隔离（真隔离=where 注入+:id 越权 403+统计在隔离集上算）；admin 四页有公司选择器（默认全部、?companyId= 切换、非 admin 传参忽略）；项目管理页读写分级（2026-10-10 用户裁定）：staff 管理本人项目；leader 见本公司全部项目、admin 见全部公司项目，但二者对他人项目**只读**（`PmiOwnershipGuard`：读=创建人+本公司 leader+admin、写=仅创建人 403 `PMI_READ_ONLY`，`/analyze` 等只读分析 POST 白名单放行；前端详情面板 `actionsDisabled` 同口径）；`/archive` 归档页仍为个人隔离（非 admin 仅本人，`archive.controller.ts`）。归属写时快照（companyId+companyName），Company 主数据表（`companies`，注册 normalizeCompany 对齐建档）。**专家库已隔离（2026-09-24）**：expert-admin 全端点（列表/详情/写操作/统计/排名/负荷/退库/违规/导出）接入 CompanyScopeService，专家归属落 `User.companyId`（录入自操作人快照、CSV 导入按表格归属；存量 29 名回填 co-swhi-sjy，seed 重建段同步兜底 `scripts/backfill-expert-company.ts` 同口径）；**抽取候选池例外（2026-10-29 用户裁定）**：抽取配额「不限公司」（companyIds 空）= 全库所有专家（expert-extraction.service 空 companyIds 不再按登录人公司收窄）——同需求方代表目录先例，工作集跨公司、全量档案隔离不变；**confirm 公司闸改留痕放行（2026-10-30 用户裁定，推翻 2026-09-24/10-29 硬 403）**：抽取确认不再 `COMPANY_SCOPE_FORBIDDEN` 硬拦（配额池抽取侧已收口；白名单口径漂移——典型：配额全不限公司时需求方代表公司仍注入白名单使其非空——曾致全库抽出的跨公司专家整组被拒），白名单外专家改告警+审计 `outOfCompanyWhitelist` 留痕放行；配套：前端 `extractionCompanyIds` 仅在配额声明了公司时并入代表公司、抽取向导「进步骤2禁回1」（2026-10-27 首设、同日废除；**2026-11-02 用户裁定锁回**：进入步骤 2 后配置冻结、顶部步骤按钮同锁，个别调整走后续步骤补选/替换；服务端 RE_EXTRACTION_LOCKED 硬闸不变）；admin 专家库页有公司选择器（全部公司=CompanySectionHeader 分组+company-counts 全量计数）。供应商库/目录不隔离；公告 public 接口不受限。关键模块:

- **首页驾驶舱** (`/dashboard`) — operational dashboard with AI panel (水叮当 summary)
- **信息发布中心** (`/notice`) — manage announcements (CRUD + publish)。**发布人编辑闸（2026-12-08 用户裁定，spec docs/superpowers/specs/2026-12-08-announcement-author-only-edit-design.md）**：编辑面全收口——仅发布人本人（`authorId`）可编辑，其他人（同公司同事/leader，**含 admin**，对齐 PmiOwnershipGuard 先例）403 `ANNOUNCEMENT_AUTHOR_ONLY`；authorId 空的存量/系统建公告仅 admin 可编辑（兜底维护口）。闸在 controller 层（`announcement-authorship.util.ts`）接 8 端点：PUT :id（正文/发布转换/定时）、附件挂载/解挂（解挂走附件反查）、bid-document 设置/更新/删除/付费确认、generate-summary（AI 摘要直调 service.update，不闸则旁路）——**scheduler 定时发布（service.update 无 actor）与终止联动/阳光推送（prisma 直写）等系统链路不经 controller、零影响**。隐藏/下架/恢复/删除是治理动作维持公司内任何人（定时重复草稿处理流要求经办人能隐藏他人待发草稿，2026-11-24 裁定）。前端：详情页「编辑」按钮按同口径收口（附件/采购文件段在 EditView 内随之不可达）；列表页批量发布仅对本人公告生效（他人跳过并提示），批量隐藏不过滤。新增编辑面端点须挂同一把闸（读源码绊线 `announcement-authorship.util.spec.ts` 钉 8 端点 + 4 治理端点不挂）。
- **供应商管理中心** (`/supplier`) — supplier approval, repository, selection, evaluation
- **专家管理中心** (`/expert`) — expert entry, repository, extraction, performance evaluation
- **AI 投标分析** — per-item LLM 投标分析：前端入口已随分工 v3 迁至 :3007 评标管理 tab（「AI 辅助评标进度」卡片：rerun-ai-analysis / retry-ai-bidders / ai-analysis-progress）；:3005 旧版 job 式页面（`/bid-analysis` 等）为死代码已删除（2026-08-14）。分析任务由 **separate worker process** 执行（见 Architecture → AI Bid Analysis Worker），不开 worker 不出队
- **招投标文档** (`/tender-write` · `/tender-review`) — tender-document authoring + AI review
- **项目 / 进度 / 工作安排** (`/procurements` · `/projects` · `/progress` · `/work-arrangements`) — procurement-project lifecycle, milestones, work assignments
- **资格条件条款**（项目管理 04 公告发布向导 → 预览确认步右栏，2026-12-11，spec `2026-12-11-qualification-clause-flow-design.md`）— 仅采购公告带。进入即 `POST /api/project-management/:id/qualification-clauses/extract`（`@PmiPending` 慢接口契约 + `@Throttle` 3/min，只读分析 POST 白名单：创建人 + 本公司 leader + admin）从 03 步标记的**正式盖章版**逐字提取资格条件条款（只许断句拆分，禁概括/改写/补造/合并；未在原文核对到的条目标黄、不丢）；逐条可改/删/增，经办勾选「已逐条核对资格条件条款…」后「确认发布」才可用——**仅已提取出条款时生效**，03 未标记正式盖章版/未识别到资格条件/提取失败三情形都不拦发布。确认稿随 `POST /api/announcements` 的 `qualificationClauses` + `qualificationClauseProvenance` 落 `AnnouncementQualificationClause`（服务端按序编号 `q1..qn`、≤100 条、单条 ≤2000 字；仅 BID_NOTICE 可带，否则 400 `QUALIFICATION_CLAUSES_NOT_APPLICABLE`；**发布落库后不可变**——编辑接口不收条款字段，改条款=撤回重发）。**仅 PMI 向导首发采购公告适用**：变更/补遗公告不重新提取（:3004 恒用首发条款），信息发布中心直发不带（接口只认 BID_NOTICE、不拦直发携带），存量公告不回填。**部署迁移先行、接口先于门户**——旧接口的全局白名单会把 `qualificationClauses` 静默剥掉（发布成功、条款丢失）。
- **开评标指挥**（项目详情「开标确认」面板）— 评标前准备与评标后收尾：供应商投标状态/专家确认/评分标准编制/监督时间线/开标进度/归档（完整归档闸门=签字闭环+回流已接收）；评标过程操作在 :3007（分工 v3，见 spec）
- **阳光采购平台推送**（天府阳光采购平台，接口文档 V2.0.6.1 共 12 个接口，我方实现 6 个：SCM0001–0006；env 三件套 `SUNSHINE_PUSH_ENABLED`/`SUNSHINE_API_URL`（测试 `http://platformtest.scjzy.net`，旧 preplatform2 已废）/`SUNSHINE_IDENTITY`——未启用或未配置=跳过并留痕；组织七字段是 `companies` 表的列、属系统内置配置，不在 .env、公司信息管理页也不展示（2026-11-03 裁定），只经发布弹窗锁定态带出）。**配置页面只有两处**（2026-12-07 全量核对，每个接口各有自己的配置区块、不能只有 SCM0001）：①**公告侧**=发布向导「同步发布至阳光采购平台」（默认不勾，勾选先经确认弹窗——2026-12-07 用户裁定：点明「本公告是否属于按规定须报送…的范围」与「确认后发布时将同步推送」；`SunshinePlatformDialog`，快照 `metadata.sunshinePublish`（公开投影视为敏感键不透出），`SunshinePushService.onPublish` 随发：除变更公告外一律 **SCM0001 基础信息先行**（`buildScm0001`，`phase` 取本次推送后的标段落点：采购公告 4 / 中标公示 9 / 流标公告 -1，弹窗基础信息区块底行可见）→ 公告侧单接口；留痕 `metadata.sunshinePushResult`）。**时间口径（2026-12-09）**：服务端出字恒按北京时间（`beijingApiTime` 固定 +8——不依赖宿主时区：生产容器在 2026-11-10 时区对齐前是 UTC，对齐设置 `TZ=Asia/Shanghai` 在服务器侧的 env/compose 里、**不在仓库**（回滚或换机器即失效；31 个 `@Cron` 里只有 2 个显式写时区，其余也靠它），按宿主本地取值差过 8 小时；SCM0001.createTime / SCM0005.publishTime 取推送时刻）；快照里弹窗填的 datetime-local 本身就是北京墙上时间、原样格式化（不能用 `new Date()` 解——宿主是 UTC 时会被当成 UTC 再 +8），带时区的 ISO 才转 +8；用例在 TZ=UTC / Asia/Shanghai 下都跑（改时区须 `runInThisContext('process.env.TZ=…')`，jest 沙箱的 process.env 是副本）；回给页面的时刻一律 ISO、由浏览器按时区显示，服务端不按宿主时区拼墙上时间串。按类目的区块：**SCM0002** 采购公告（发布时间/截止时间/51 号文发售期是否满足+原因；正文随公告、附件与跳转链接为平台预留字段不推）；**SCM0004** 中标公示（发布时间/发布人/公示期起止/51 号文/候选单位名单（名次·名称·投标金额万元·供应商标识）/公示内容（**填了用填的、留空才随公告正文**——此前后端恒取公告正文把经办填的顶掉，已修；文档标限长 100 字，联调确认）/**变更集合**（文档必传：首发传空集合（联调确认空数组语义）；勾「本次发布为中标候选人变更」填轮次后 `changes:[{round,candidates}]`，名次 0 的门户不显示））；**SCM0006**（平台名「终止招标信息」，未单设流标接口——系统里这类公告只有流标公告一种；弹窗区块按系统叫法「流标公告信息」，说明里注明对接的平台接口；发布时间/发布人/公示期起止/公示内容 ≤2000 字；**阶段落 -1 流标**，不落 -2 终止招标——2026-12-07 用户裁定：项目终止走另一条路且有发布闸、发不出这类公告，不加经办选项，与水利厅报送「投标项目流标报流标」同口径；真正的终止招标目前不推平台、标段停在上一个阶段，终止是否须报送待联调确认）；**SCM0003** 变更/补遗（单接口直发 `changes:[{unique,publishTime,round,content}]`，**不带 SCM0001**——基础信息已由首发公告建立，弹窗对变更类目不再渲染基础信息表单只留一句说明；区块为锁定态：发布时间=公告公示起、轮次与内容=变更登记注入，2026-12-07 用户裁定；`planUnique` 缺项目 id 时回落配置里的项目/计划编码；留痕同公告）。②**中标结果 SCM0005（2026-12-07，用户裁定「放在中标通知书发布的配置中」）**：归档后「开标确认」面板 `PublicityBanner` 的中标通知书发出框内「同步中标结果至阳光采购平台」勾选（默认不勾，勾选先经确认弹窗，与向导同口径）→ 配置弹窗 `sunshine-award-result.tsx`：**招标基础信息（SCM0001）只读核对段**（取本项目最近一次已发布且快照启用的公告的 `sunshinePublish.config`，溯源键须与标段键一致；此前没同步发布过 → 提示平台缺基础信息、只推结果）+ 中标结果段（标段键/标包名/中标人/中标金额（万元 4 位小数）/统一社会信用代码只读核对）+ 经办只填 结果公示内容（≤5000）/发布人/是否对外发布公示/供应商标识 → 随 `POST /bid/projects/:id/award-letter/deliver` 的 `sunshineResult` **同步等平台回执**后返回（配置有误在落库前 400 `SUNSHINE_RESULT_CONFIG_INVALID`，推送失败不改写已发出的通知书；proxy 慢档后缀 `/award-letter/deliver`、`/sunshine-award-result/push`——留 15 秒快速档会把已交付的通知书掐成 504）；推送顺序与公告同构：**有基础信息先推 SCM0001（phase=10 招标完成——文档阶段 8 已定标/9 公示已发布/10 招标完成，中标结果落 10，联调确认）再推 SCM0005**，基础信息被拒即止；通知书已发出后可在签收卡补推/重推（`POST …/sunshine-award-result/push`，闸=已发通知书 `AWARD_RESULT_BEFORE_LETTER`；`GET …/sunshine-award-result` 回预填数据、基础信息与最近一次留痕）。口径：`planUnique`=`packageUnique`=项目管理项 id（与首发公告 SCM0001 的 `unique` 同键，无宿主回落投标项目编号）、`unique`=`${planUnique}-result`（同标段重推=覆盖）、`winnings.supplierCode`=中标人 `Supplier.creditCode`（缺失**不外发**，留痕 blocked）、`winningAmount`=`BidEvaluationResult.bidPrice`（元）÷10000 保留 4 位（缺失不外发）、`companyUnique` 缺省取信用代码、发布人留空回落操作人姓名；**留痕落 SystemConfig `sunshine:award-result:<projectId>`（整条覆盖只留最近一次）——不落 `AwardLetterDelivery`：供应商门户 `myAwardLetters` 把通知书行整行透出**；`SunshinePushService` 无状态，`BidModule` 与 `AnnouncementModule` 各注册一份（两模块已互引，同 `GbCodeService` 双挂先例），`BidService` 里 `@Optional()` 注入（单测直构降级）。已知待办：弹窗里的发布时间/公示期起止是打开弹窗时的值，之后在向导里改了公示期不会回写快照（P2）；SCM0004 空集合语义、公示内容限长、中标结果阶段落点三项待联调确认。未实现：SCM0007/0008 预警、SCM0009 开标、SCM0011 供应商、SCM0012 合同（哪些必对接待与平台确认）。

**Access:** Log in with a `staff`/`leader` account (e.g. `Swhi-CGZX-01` leader / `Swhi-CGZX-05` staff, password `<用户名>@2026`). 登录后落地页由 `UserSettings.defaultHomePage` 决定（种子用户多为 `/work-arrangements`；未设置时按 `urls.ts` 兜底 `/dashboard`）。 `陈源远` resolves to `bid_host` here per `PORTAL_ROLE_PRIORITY.web` — it is NOT the procurement login.  
**Login cookie:** `token_web`.  
**Target audience:** Procurement administrators.

### 专家门户 (`expert-portal`, :3006)

The bid expert evaluation workstation. Core workflow (5-step wizard):

1. **身份核验** — identity verification and avoidance confirmation
2. **标书／响应文件获取**（按项目采购方式取词）— encrypted bid document retrieval and decryption
3. **辅助评标** — AI-assisted review with risk scoring and compliance analysis
4. **专家打分** — independent scoring across 5 categories (qualification, responsive, business, technical, price)
5. **评标报告** — final report generation and confirmation

Also includes a dashboard (project list + statistics) and profile management (expert info editing, review records).

**平板形态（TAB-SYNC-01 配对制，2026-11-12）**：平板是独立路由组 `(tablet)`（`/tablet` 工作台 + `/tablet/evaluate/[id]` 触屏打分页——平板只存草稿、正式提交在桌面端），与桌面路由互为**直接入口**——proxy 不做任何设备形态强制弹转（2026-10-26 已删 `isTabletMode()`/平板隔离改道/UA 检测；勿再引入形态猜测/自动改道）。登录页「平板/桌面互切」链接与 proxy `?device=` 分支/`device_mode` cookie 已删（2026-11-18 用户裁定 B：cookie 零消费=死代码，且互切链接引导平板走全量登录与配对制冲突——平板全量登录曾致评标期账号锁死）；登录页无任何平板入口（同日二次裁定：连配对引导文案亦删——平板入口仅桌面出码配对与 /tablet 直达两条）；直接访问 `/tablet` 仍走闸门弹回 `/login?redirect=/tablet` → 登录后直达（此流程不依赖 device cookie）。进入平板评标 = 桌面评分步「配对打分平板」出码（`POST /expert/projects/:id/pairing-ticket`：90s 单次、核验三件套齐+口令已验+活动会话）→ 平板 `/tablet/pair` 公开页（密码重证 3 次烧票+留档照）→ `POST /auth/expert-pairing/claim` 签**受限 JWT**（`scope=tablet-pairing`、`sid`=桌面会话、TTL 12h、Redis 登记 `expert-pairing:{jti}`）写 `token_expert` 同命名空间——**配对不迁移**（2026-11-12 用户裁定推翻 09-22 迁移制）：桌面全量会话常活，双端并存同步打分（spec `docs/superpowers/specs/2026-11-12-tab-sync-01-tablet-pairing-design.md`；旧 `/tablet/claim`/transfer 端点已删）。受限令牌写面白名单（`auth/tablet-pairing.scope.ts`+全局 `PairingScopeGuard` 默认拒绝）：草稿（恒 tablet 槽）/手写备忘/focus-hint/room-code verify/留档照/会话维持/只读全集；pid 绑定非配对项目 403 `PAIRING_PROJECT_MISMATCH`；桌面解绑或平板登出 → 401 `PAIRING_REVOKED`；桌面登出/他处重登 → 401 `SESSION_REPLACED`；平板登出只吊销配对、不清桌面 `webSessionId`。草稿双槽合并=服务端逐键取 per-entry `savedAt` 新者（`expert/score-draft-merge.util.ts`——旧「本设备槽优先」×回声同键静默分叉已修）。闸4 对第三方全量登录不变（409 `ACCOUNT_EVALUATING`，文案增配对引导）；窗口未开（签到前）平板可全量登录、互踢语义不变。**平板须独立设备或独立浏览器 profile**（`token_expert` cookie 同浏览器全局唯一，同浏览器双开会互踩 cookie）；平板 15min 空闲自动登出=解除配对，续用须桌面重新出码。

**Access:** Requires login as `bid_expert` role.  
**Login cookie:** `token_expert`.  
**Target audience:** Expert evaluators assigned to bid projects.

### 开评标管理端 (`bid-portal`, :3007)

**开标+评标全过程执行终端**（2026-08-13 分工 v3）。总则：**:3005 与 :3007 是不同的人在不同地方的工作**——:3005 是采购中心办公室（评标前准备 + 评标后收尾），:3007 是开评标现场（主持人/admin）。:3005 确认能开标（按时开标）后项目流转给 :3007；**开标与评标过程中的事全归 :3007 管理**，直到评标结束；评标结束后 :3007 线上把开评标数据流转回 :3005（开标文件包 + 评标回流包），线下打印签字（评标签字包）。阶段流转：按时开标 :3005、启动评标 :3007、完整归档 :3005；流标：开标前 :3005、评标中（异议裁决）:3007。（评标管理/异议裁决/澄清答疑已迁至 :3007 工作区「评标管理」tab；:3005 面板已移除对应三区块。）页面：

- **开标任务板** (`/bid`) — 只读，两分区：「开标中」（解密/唱标/确认/异议四计数）/「评标中」（专家签到·投标计数，进入工作区默认评标 tab）；30s 轮询 + 回前台即时刷新、API 故障显错误横幅并保留最近数据（O5/O6，2026-08-28）；行操作进入项目工作区。归档/流标项目在「归档端」(`/bid/archive`)；截标已过未确定开标的 DOWNLOAD/SUBMIT 项目不在本端展示（原「待确定开标」分区已于 2026-07-29 删）
- **开标大厅** (`/bid/open?id=`) — 实时开标执行：组建开标会话（主持人+解密窗口必填/监督人选填，同阶段幂等写 `BidOpeningSession`）、供应商解密（单条/批量）、唱标录入、开标异议处理、会场交流（ExchangeDrawer）、**监督视图**（原监督端折叠内嵌：时间线/异常事件/批注/日志表/大厅交流只读）、开标完成后横幅【完成开标·移交】生成开标文件包（FileAsset `category=bid_opening_handover`，JSON + SHA-256 指纹，存 MinIO）并 WS 广播 `opening:completed` 回传 :3005（幂等、不改 stage、非启动评标闸门），:3005「开标进度」区块展示「资料已接收·下载」
- **项目工作区** (`/bid/project/[id]?tab=`) — 四 tab「开标大厅（嵌入大厅组件）／评标管理（**全操作**，2026-08 从 :3005 迁回：启动评标·专家进度·AI 辅助评标进度卡片·评分矩阵·排名·3 步生成评标结果向导·专家异议裁决（含评标中流标）·澄清答疑）／评分标准（只读：评分项+得分点，编制归 :3005）／评标签字（新增）」；默认 tab 随阶段（EVALUATING→评标管理，其余→开标大厅）；旧链接 `/bid/open?id=` 兼容重定向至此
- **评标签字**（工作区 tab，2026-08 新增）— 评标结果生成后可用：生成签字包 PDF（《评标报告》十项法定内容 + 签字页含「评标专家声明」与在线操作留痕 + 个人评分确认表×N + 异议工单 + 澄清纪要 + 动议决议）→ 主持人打印 → 专家现场手写签字 → 扫描回传 → 逐专家登记「已签字 / 拒绝(附书面不同意见) / 视为同意(拒绝且未陈述理由)」→ 全员闭环 → 生成评标回流包流转回 :3005。完整归档闸门 = 签字闭环 + 回流已生成。详见 `docs/superpowers/specs/2026-08-13-expert-paper-signing-design.md`

:3005 保留（不迁）：「开标确认」面板的评标前准备（供应商投标状态·催促未投递、专家确认·正选候补替换（开标后、评标启动前、未签到可换；2026-09-23 口径修订）、评分标准编制、监督时间线、开标进度·开标前流标、主持人指派·延时开标·按时开标）与评标后收尾（评标回流接收、完整归档·签字闭环闸门、公示、中标通知书）。评标管理/异议裁决/澄清答疑已迁回 :3007（:3005 面板对应三区块已移除）。主持人指派口径（2026-10-15）：候选=项目公司内 bid_host/leader/staff（active 未冻结，admin 不入候选；GET /bid/hosts?projectId= 按项目公司过滤，存量无归属回退操作人公司）；:3007 现场执行权跟随指派而非角色——原 17+6 处 @Roles('bid_host','admin') 主持端点改四内部角色+`AssignedHostGuard`（admin 或被指派本人放行，未指派的同公司 bid_host 亦 403 NOT_ASSIGNED_HOST）；staff/leader 登 :3007 须走 :3006 分流（直登 bid 门户按 portalForRole 落地 token_web）。

**Authentication flow:** `admin`/`bid_host` users authenticate from the public portal's "在线开评标系统" card → redirected to expert portal (:3006) login → non-bid_expert roles get cookie `token_bid` written (auth port-roles 分流) → post-login redirect to bid portal (:3007). The bid portal sends `X-Portal: bid` for API calls.

**Access:** Requires login as `admin`, `bid_host`, `leader`, or `staff` role (port-roles 允许集).  
**Login cookie:** `token_bid`（独立命名空间；旧文「共用 token_web」已随 auth port-roles 体系重构过时）.  
**Target audience:** Bid opening hosts, administrators, supervisors.

### 水叮当智能助手 (`assistant`, :3008)

Standalone AI chat assistant powered by DeepSeek LLM. Provides procurement domain knowledge, bid analysis Q&A, and operational guidance. Features a full-screen chat interface with fluid cursor effects and video background. **系统操作知识双层挂载（2026-11-04 用户裁定「建立知识库+内置内容」）**：①SYSTEM_KNOWLEDGE 内置骨架（门户分工/九阶段 canon/六方式差异铁律/防伪铁律——操作步骤只能来自骨架或知识库命中，未覆盖细节明说「以系统页面为准」，严禁编造）；②共享知识库「系统操作指引」（domain=assistant 域，RAG 按问检索 top5）挂 4 篇分步操作文档（谈判/直接/公告型四方式/总览，源=knowledge-seeds/*.md 从 11-02 流程图册蒸馏）——**db:seed 清库后须重跑 `npx tsx scripts/seed-assistant-kb.ts` 重建**（幂等按文件名跳过；库发现走 Prisma 直查——/knowledge 列表端点硬编码只回审查域）。

**Access:** Public — no login required. Sends `X-Portal: assistant` header.  
**Target audience:** Any user seeking AI assistance.

## Role→Portal Routing

`packages/config/src/urls.ts` maps roles to post-login destination portals:

| Role | Portal | Landing Path |
|------|--------|-------------|
| `admin` | bid (:3007) | `/bid` |
| `bid_host` | bid (:3007) | `/bid` |
| `supplier` | supplier (:3004) | `/dashboard` |
| `bid_expert` | expert (:3006) | `/` |
| unknown | public (:3002) | `/` |

## Development Commands

```bash
# Install dependencies
pnpm install

# Infrastructure
pnpm infra:up        # Start PostgreSQL, Redis, MinIO
pnpm infra:down      # Stop
pnpm infra:logs      # View logs
pnpm dev:kill         # dev 链清理（2026-11-19 分级）：默认清链（guard+10 链端口+api 残树，**不动常驻 OCR/embedding**）；`--api` 只清 API、`--services` 只清两常驻服务、`--all` 全量（服务僵死逃生门）、`--list` 干跑；叠树/半死恢复一律 `pnpm dev:kill && pnpm dev`——main.ts 有 listen 预检（端口占用即 exit 1 秒退），勿再手工起并行救援 watch 树

# Build shared packages (required before first app start)
pnpm --filter @water-erp/shared build
pnpm --filter @water-erp/config build
pnpm --filter @water-erp/ukey build
pnpm --filter @water-erp/client build   # dist 消费且不入库，漏建则门户 tsc 全线隐式 any（2026-09-14 CI 12 连红实录）

# Database
pnpm db:generate     # Generate Prisma client
pnpm db:migrate      # Run migrations
pnpm db:seed         # Seed data (idempotent + destructive — see Seed Data)
pnpm db:studio       # Open Prisma Studio

# Start all（9 门户（含 bigscreen/mobile）+ ai-bid worker + api-guard + OCR :8110 + bge-m3 :8003——链 13 成员；后两者为常驻服务，成员=「确保常驻后退出」，重启 dev 不连带，见下方常驻注记）
pnpm dev

# Start individual apps
pnpm dev:api         # :4001
pnpm dev:public      # :3002 信息门户
pnpm dev:supplier    # :3004 供应商门户
pnpm dev:web         # :3005 采购管理工作台
pnpm dev:expert      # :3006 专家门户
pnpm dev:bid         # :3007 开评标管理端
pnpm dev:assistant   # :3008 水叮当助手
pnpm dev:bigscreen   # :3010 大屏（已在 pnpm dev 内，也可单独启动）
pnpm dev:mobile      # :3011 移动驾驶舱（数据库/台账/进展 手机端只读，已在 pnpm dev 内）

# AI 投标分析 worker（独立进程 — 必需，否则 per-item 分析任务不出队执行）
pnpm --filter api dev:worker:ai-bid-analysis   # = nest build && node dist/ai-bid-analysis-worker.js（dist 镜像 src，无 dist/src 层）

# Mock U盾中间件（已于 2026-10-19 退役——systemd 已 stop+disable）
# 供应商端 SCCA 适配时已删 mock 轨；专家端自动回落浏览器软证书（MockUKeyAdapter，零进程零端口）
# 命令保留但不应再启动：
# pnpm dev:ukey-mw          # :17999（已退役）
# pnpm dev:ukey-mw-guard    # :17999（已退役，guard 会因 systemd 不在而尝试拉起——生产不应启用）
# （2026-10-28 已从 pnpm dev 链移除 guard——dev 不再复活 :17999）

# OCR :8110 / bge-m3 :8003（常驻服务 2026-11-19：setsid 守护、dev 重启不连带）
pnpm dev:ocr         # = services-up.sh ocr：确保常驻（在跑则跳过）后秒退——dev 链成员同款
pnpm dev:embedding   # = services-up.sh embedding：同上
pnpm services:up     # 手动确保两个常驻守护（崩溃自动重启；vLLM/OCR 命令行唯一权威在 scripts/services-up.sh）
pnpm services:down   # 停常驻服务（= dev:kill --services）

# Build
pnpm build
pnpm build:api | build:supplier | build:web | build:expert | build:public | build:bid

# Lint
pnpm lint
pnpm --filter api lint
pnpm --filter <app> lint
```

> **dev 堆上限固化（2026-11-19）**：根 `package.json` 10 个 Node 进程 `dev:*` 脚本（8 门户+api+ai-worker）前置 `NODE_OPTIONS='--max-old-space-size=8192 --enable-source-maps'`——命令级赋值覆盖终端继承值（防 96G crutch 残留复发 2026-10-29/11-19 两轮「Turbopack 原生层 std::bad_alloc 静默 exit 0」死亡螺旋）；ocr/embedding/guard 为 Python/bash 不适用；**勿当冗余清理**。`dev:ai-worker` 的赋值在 `&&` 右侧 pnpm 命令上（落 sleep 上不生效）。 这两条脚本另带 `LOG_COLOR="${LOG_COLOR:-on}"`（2026-12-02 控制台日志着色，开发链默认开——API 的输出恒为管道，去掉就没有颜色；`LOG_COLOR=off pnpm dev` 仍可关），同理勿当冗余清理；`dev-api-guard.sh` 拉起的实例输出进日志文件，那边默认 `off`。

> **常驻服务（2026-11-19 用户裁定「embedding/ocr 常驻，dev 重启不连带」）**：OCR :8110 与 embedding :8003 由 `scripts/services-up.sh` 以 setsid 脱离终端拉起 dev-supervise 守护（日志 /tmp/water-erp-service-*.log）——`pnpm dev` 的 dev:kill 默认不清 8003/8110，链成员改为「确保常驻后退出」（忘记 services:up 也会在首次 dev 自动常驻）。守护器判定=pgrep+逐 PID cmdline 复核（vLLM 模型加载窗口端口未开，只查端口会双拉抢 GPU；误报跳过=服务停机，勿简化）。服务僵死重置：`pnpm services:down && pnpm services:up`；彻底重置：`pnpm dev:kill --all`。

### Node 24 + Turbopack

Next.js 16 defaults to Turbopack, and all `dev` scripts use it (no `--webpack`). An earlier Node 24 incompatibility with `lightningcss` (the Turbopack CSS backend) once forced every `dev` script onto `--webpack`; this is resolved as of `lightningcss` 1.32.0 on Node 24.16, so `--webpack` has been removed and the webpack-only `webpackMemoryOptimizations` flag dropped from `web/next.config.ts`. Do not reintroduce `--webpack`. If a Turbopack CSS regression appears, verify the native binding before falling back: `node -e "require('lightningcss').transform({filename:'a.css',code:Buffer.from('.a{color:red}')})"`.

`packages/config` and `packages/shared` compile to `dist/` — re-run their build after editing either.

### Tests

```bash
pnpm --filter api test              # All unit tests
pnpm --filter api test:watch        # Watch mode
pnpm --filter api test:cov          # Coverage
pnpm --filter api test -- <pattern> # Single spec
pnpm --filter api test:e2e          # E2E tests (uses seed data + cookie auth)
```

E2E suites (`apps/api/test/`): `auth`, `bid`, `supplier`, `upload` — each logs in via seeded accounts, makes authenticated requests, and verifies response contracts. Unit tests live co-located with source (`*.spec.ts` in `src/`).

> **jest + ESM-only deps (pnpm):** `jest.config.js` 与 `test/jest-e2e.json` 用两条互补的 `transformIgnorePatterns`（pnpm 的 `.pnpm/<pkg>@<ver>/node_modules/<pkg>/` 含两段 `node_modules`，单正则会回溯误判）+ ts-jest `allowJs`，转译 ESM-only 依赖（`htmlparser2` / `@paralleldrive/cuid2` / `@noble/hashes`）。**新增 ESM-only 依赖导致测试报 `Cannot use import statement` → 加进两份 allowlist。** `test:e2e` 带 `--forceExit`（Nest 留有 Redis/BullMQ handle）。

> **端到端用例与数据库连接（2026-12-10）**：`PrismaService` 带销毁钩子——`app.close()` 会断开应用自己的连接池；用例里**自己另建的** `PrismaClient`（探针、准备数据用的）要自己 `$disconnect()`。CI 的数据库上限 100 个连接，每个连接池的上限随核数走（默认物理核数×2+1）：远端 e2e 在末尾几个套件报 `too many clients already`，先查是不是哪份用例漏了连接，别去改那几个套件（2026-12-09 实录）。本机核数多、每份用例的池更大，余量比 CI 还紧——本机全量跑不出 CI 的结论；量一份用例漏不漏，让最小的探针文件排在同一个 jest 进程的最后数 `pg_stat_activity`。jest 的默认缓存目录是 `<临时目录>/jest_<用户号的 36 进制>`（本机 `/tmp/jest_rs`），全机共用——`--clearCache` 会把别的会话的缓存一起清掉，要清先给自己的工作区单独的 `--cacheDirectory`。

## Seed Data

`pnpm db:seed` is **idempotent and destructive** — it `TRUNCATE ... RESTART IDENTITY CASCADE` on all business tables, then reloads from JSON snapshots at `apps/api/prisma/seed-data/*.json`. Edit the JSON snapshots to change seed data; `seed.ts` just orchestrates the load.

> **2026-11-16 快照瘦身裁定**：业务演示数据（公告/投标项目/进度/评审/通知/工作安排/AI 分析件等）已全部移出快照——种子只保留「账号 + 供应商 + 专家」基础库（连同公司主数据、知识库/合规规则/范文库等内容库与 FileAsset 文件登记），重灌后业务面为空库起步、从零积累；运行中库已于同日按同口径清理。勿再向快照回灌业务演示数据。

Passwords follow `<username>@2026` convention:

| Account | Password | Role | Portal |
|---------|----------|------|--------|
| `重庆蜀通岩土工程有限公司` | `supplier@2026` | supplier (approved) · 原 `supplier1` | 供应商门户 (:3004) |
| `四川水发建设有限公司` | `supplier@2026` | supplier (approved) | 供应商门户 (:3004) |
| `中科院成都信息技术股份有限公司` | `supplier@2026` | supplier (approved) | 供应商门户 (:3004) |
| `四川省通信产业服务有限公司` | `supplier@2026` | supplier (approved) | 供应商门户 (:3004) |
| `成都华西物资供应有限公司` | `supplier@2026` | supplier (approved) · 原 `huaxi` | 供应商门户 (:3004) |
| `Swhi-CGZX-01` | `Swhi-CGZX-01@2026` | leader · 采购中心领导 | 采购管理工作台 (:3005) |
| `Swhi-CGZX-05` | `Swhi-CGZX-05@2026` | staff · 采购中心员工 | 采购管理工作台 (:3005) |
| `Swhi-CGZX-00` | `Swhi-CGZX-00@2026` | leader · 董事长（工作台董事长变体+受限导航，见 `apps/web/src/lib/workbench-profiles.ts`） | 采购管理工作台 (:3005) |
| `SWDG-01` | `SWDG-01@2026` | staff · 水发集团（落地 /tender-write+受限导航，见 workbench-profiles.ts） | 采购管理工作台 (:3005) |
| `Swhi-CGZX-admin` | `Swhi-CGZX-admin@2026` | admin · 密码审批等管理功能 | 采购管理工作台 (:3005) |
| 专家姓名（如 `杨睿`） | `<其身份证号，见 ExpertLibrary.json>` | bid_expert | 专家门户 (:3006) |
| `陈源远` | `陈源远@2026` | bid_host | 开评标管理端 (:3007) |

> **「陈源远」账号**：username 复合唯一 `[username, role]` 机制的存量注记——原 mall 同名账号已随采购商城下线（2026-10-28）删除，现存唯一「陈源远」为 bid_host（开标端登录：专家门户 admin tab / :3007）。注意 `PORTAL_ROLE_PRIORITY.web` = `[leader, staff, bid_host, admin]`（原 `procurement_staff` 幽灵账户已于 2026-08-20 删除），故「陈源远」从采购管理端 :3005 登录会解析为 `bid_host`、采购功能 403——**:3005 请用 `Swhi-CGZX-*` leader/staff 账号**（口令 `<用户名>@2026`，见上表与 `water-erp/ACCOUNTS.md`）。详见 `auth.service.ts`。
详见 `auth.service.ts`。另：专家门户 (:3006) 登录页原 dev 演示账号预填/填充按钮（`DEMO_ACCOUNTS`）已于 2026-09-18 删除——登录表单初始为空，请直接用种子账号（专家 `111111111111111111`、管理员 `Swhi-CGZX-admin@2026`）。

> `admin` role 已有种子账号 `Swhi-CGZX-admin`（密码审批等管理功能；登录口令 `<用户名>@2026`）。开评标管理端 (:3007) 演示请用 `陈源远` (bid_host)。

> **评审专家库（180 名，2026-10-19 换血）**：唯一来源 `apps/api/prisma/seed-data/ExpertLibrary.json`（集团拟入库名单，8 家公司：集团本部 30/设计院 47/建设 30/投资 18/能源 5/亭子口 10/向家坝 20/引大 20——后 4 家公司主数据由 seed `SEED_COMPANIES` 建档）。`seed.ts` 公司归属重建段 1.45 清空快照旧专家后按名单整体重建：**用户名=姓名、口令=身份证号**、`entryStatus=ACTIVE`、归属公司直挂 `companyId`（分公司/下属简写单位并入母公司，原表单位入 notes）。旧 187 名真实库导出快照（`User.json`/`ExpertProfile.json`）不再是专家来源（会被 1.45 清空，勿再从其恢复专家）。
>
> **专家库的破坏性动作与留痕（2026-12-08，审计第 4 处，spec `docs/superpowers/specs/2026-11-24-other-portals-audit-batch1-remediation-design.md` §3.4）**：①**清空名单**（`POST /expert-admin/clear-expert-roster`）只对从没上过项目的专家生效——挡闸=「存在任一未婉拒（`invitationStatus != 'declined'`）的工作位，不论项目阶段（含已归档、流标）」，命中即整单 409 `EXPERT_HAS_REVIEW_HISTORY`（文案点名前 3 人、指引改用「退库」，并提醒**正在参加开评标的专家等项目结束再办**——停用即 `isActive=false`，AuthGuard 对停用账号的每个请求回 401，在评的专家一停用就被挡在门外）；确认词、勾选集校验、审计断链与整体回滚不变，返回的三个数是数字（此前原样吐 Prisma 的 `{ count }`，成功提示显示成 `[object Object]`）。**上过项目的专家走「先停用、再退库」**，别给这条路径加「删账号留评标记录」的旁路（删用户行会连带删工作位与评分链）。②**种子导入入口已删**（`POST /expert-admin/import-from-seed` 的路由、服务方法与工作台 `proxy.ts` 白名单项——读的是废弃快照、无审计、无调用方；请求回 404，勿恢复；守卫 `expert-admin.seed-import-retired.spec.ts`）。③**批量画像** `POST /expert-admin/extract/profiles` 请求体 `{ projectId, userIds }`：`projectId` 必填（400 `PROJECT_ID_REQUIRED`）并过 `ProjectCompanyScopeGuard`（他公司员工 403，admin 例外），项目不存在 404；请求体是带装饰器的 `ExtractionProfilesDto`（全局校验管道对内联类型不校验）；**`ProjectCompanyScopeGuard` 对「带了项目编号但不是文本」（数组、对象、数字……）一律 400，不看角色**（终审实证：原先判断不了类型就放行、处理器再 `String()` 强转，把编号包成单元素数组发来就能拿到他公司项目的数据；同族 `extract/analysis` 是同一个写法，随守卫一并关掉）——**正文里带项目编号的路由用带 `@IsString()` 的 DTO，不要 `String()` 强转**（守卫先于校验管道执行，进程内用例 `expert-admin.profiles-route.spec.ts`）；**电话逐人判**——在本项目工作位名单内、或属操作人公司视野（admin 不限）的给明文并逐人写 `SensitiveAccessLog`（`ExpertProfile`/`phone`/操作人/请求地址），其余人五项指标照常、电话给掩码（前 3 后 4）；视野只按操作人本人公司解析（**不带门户来源头**——那个头调用方能自报，只用于统计口径，不拿来放宽明文）；没有操作人一律掩码；没填电话的不写留痕。抽取页补拉请求带当前项目，去重键里带项目。④**录入与 CSV 导入必须带身份证号**：`CreateExpertDto.idNumber` 必填、格式 `^(\d{15}|\d{17}[\dXx])$`（单一实现 `expert/expert-id-number.util.ts`，不做 18 位校验位；DTO 上一个自定义校验器，没填与格式不对各只出一句）；**录入与 CSV 导入的口令链只剩「填了的口令，否则身份证号」，不再有默认口令**（服务与 DTO 有读源码的绊线）；种子 `apps/api/prisma/seed.ts` 与名单导入脚本 `apps/api/scripts/import-expert-library.ts` 对缺证号的条目仍回退旧默认口令（名单 180 条都带证号，回退走不到；库里有没有这样的账号看下面的核对脚本）；证号先去首尾空格再存、再算口令；CSV 缺证号或格式不对的行「跳过」并写明原因，这类行的单位名不参与归属指定。专家口令等于身份证号是有意设计，不动。⑤**存量核对**：`apps/api/scripts/check-expert-default-password.ts`（只读、只出三个计数）——`cd apps/api && node --env-file=.env ./node_modules/tsx/dist/cli.mjs scripts/check-expert-default-password.ts`；2026-12-08 开发库 180 个账号、旧默认口令 0、没有口令 0。**审计条目 M4-3（候选池、邀请跟进、抽取 PDF 三处明文电话出口补留痕）不在本处**——设计 3.4 的标题带着它，五条设计里没有对应的一条，另票；这三处出口现在仍不留痕，本处的掩码只管批量画像这一个接口。接口与 :3005 同批部署（新门户配旧接口时，清空弹窗写着不能清、接口却放行）。
>
> **供应商登录**：同理，`seed.ts` 会把所有供应商用户名重置为**公司名**、口令统一为 `supplier@2026`（与上表一致）。故供应商一律用「公司名 / supplier@2026」登录，不再有 `supplier1`/`huaxi` 等短用户名。

## Architecture

### Port Definitions

`packages/config/src/ports.ts` is the **single source of truth** for all port numbers:

```
api: 4001, public: 3002, supplier: 3004,
web: 3005, expert: 3006, bid: 3007, assistant: 3008
```

**生产域名双轨（2026-10-26，《子域名申请单》已处理·新终版）**：`packages/config/src/domains.ts`（`PORTAL_DOMAINS` + `inDomainFamily` + `portalFromHostname` + `portalOriginForHost`）——`*.scsfjt.com` 家族 7 业务（ssyc/api-/supplier-/expert-/procurement-/bid-/mobile-ssyc）。四个消费面同口径「域名访问跳域名、端口/IP 访问跳端口」：
1. **浏览器互跳** `portalURL()`/`landingURL()`：当前页经域名家族访问 → 目标门户子域（无端口、协议随当前页）；端口/IP 访问 → 端口互跳不变。
2. **后端外发链接** `apps/api/src/common/portal-link-origin.ts`（RSVP 回执等）：请求 Origin/X-Forwarded-Host 判家族 + X-Forwarded-Proto 定协议（缺省 https）。**邀请回执链接（2026-10-27 用户裁定）域名模式恒根域 `https://ssyc.scsfjt.com/rsvp?t=…`（供应商/专家统一，`resolveRsvpLinkOrigin`）**——根域 `/rsvp` 是信息门户桥接页（token 双探询 expert/supplier 公开校验端点后跳对应门户子域）；IP:端口→同 IP 换端口、localhost→本机 LAN IP（与 resolvePortalLinkOrigin 一致）；游客回执页首跳 307 是 proxy.ts 随机背景 cookie 重投，浏览器一跳渲染。生产确定性可选 `SUPPLIER_PORTAL_URL`/`EXPERT_PORTAL_URL` 显式覆盖（dev .env 勿设，会杀 LAN 自适应）。
3. **Next middleware API 回源（server-internal 跳）**：五门户 proxy（web/supplier/mobile 转发 `/api/*`、expert/bid 鉴权 fetch）与 public/expert/bid/bigscreen 转发 `/api/*` 的路由处理程序（2026-11-30）一律 `apiLoopbackOrigin()`——env 覆盖（`API_SERVER_URL` 旧别名 > `API_ORIGIN`；middleware 边缘运行时为**构建期内联**，分机部署须构建时设）> 本机回环 `127.0.0.1:4001`。**勿按请求域名家族推导公网 api 子域**——middleware→API 不出机器，绕公网会引入 hairpin NAT/二次 TLS/二次反代三重风险（2026-10-27 复盘）；expert/bid 的**登录跳转**（浏览器面门户跳）仍走 `portalOriginForHost('expert', Host头, X-Forwarded-Proto)` 双轨。浏览器 WS 直连面已不走 api 子域（2026-11-03 起统一 `gatewayWsUrl`：域名=同源、端口/IP=直连 `:4001`），与本条勿混。**2026-11-17 bug#163 起域名模式同源 `/socket.io` 由门户自身转发**（supplier/web=proxy.ts 分支、bid/expert=next.config rewrites；生产门户 vhost nginx 无该 location 且网络部门不可改）——WS 升级过不了 Next 层恒降级轮询（通知组件已改轮询优先），API 三网关 `addTrailingSlash:false` 双形式兼容新旧客户端；若日后网络部门给门户 vhost 配 `/socket.io` location（无尾斜杠前缀+Upgrade 头）可自动恢复真 WS 升级。
4. **WS 握手门户判定** `bid.gateway.ts` `portalFromHandshake`/`tokenFromHandshake`（notification.gateway 复用同函数）：X-Portal 头 → **query.portal 自报**（2026-11-09 增：gatewayWsUrl 同源反代模式下，同源 GET 握手浏览器不带 Origin 头、XHR 轮询加不了自定义头——各门户 io() 以 `query:{portal}` 自报，7 消费点；portal 值仅作 cookie 名选择器、JWT 校验仍强制，无提权面）→ Origin 端口 → **Origin 子域反查**（`portalFromHostname`）——缺源落 default 读 token_web（2026-11-09 生产实录：域名同源模式下主持人/供应商 WS 每秒被拒重连、浏览器侧带 sid 的 POST 全 400）。门户 nginx `/socket.io/` location 建议仍注入 `X-Portal <portal>` + Upgrade/Connection 头（双保险；老 host-only cookie 会话须重登一次才带上跨子域 token）。chat.gateway 故意跨命名空间读全 token，不走此链。
5. **HTTP cookie 解析门户判定** `auth/portal-cookie.ts` `portalFromRequest`（2026-11-09b 同族收口）：X-Portal 头 → Origin/Referer 端口 → **子域反查**（`portalFromHostname`；mobile→web 命名空间、api→undefined）——门户页 `<a href="/api/...">` 直链下载/预览（门户 nginx `/api/` 反代不注入 X-Portal、浏览器 GET 导航不带 Origin 仅无端口 Referer）生产域名模式曾恒 401「未登录」（实录：专家端「标书获取」预览谈判采购文件；dev 端口模式 Referer 带 :3006 故从未复现）。2026-11-30 起端口/IP 模式下这一环由门户转发补上：public/expert/bid 的 `src/app/api/[...path]/route.ts` 见请求没带 X-Portal 就补本门户标识，直链不再依赖 Referer 回退（大屏只调公开接口不补）；域名模式 `/api` 不经门户进程，仍靠此回退。同族防漂移：新增直链/WS 消费点必须携带门户身份或确认此回退覆盖。
**申请单未列业务（assistant :3008 / bigscreen :3010）无子域**，域名模式下回退端口口径。**跨子域 cookie 是第 5 个消费面（2026-10-26 补）**：各门户子域是不同 host，dev「cookie 不分端口」的天然共享不存在——`auth.controller.ts`/`ca-auth.controller.ts` 的 `COOKIE_OPTS` 经 `COOKIE_DOMAIN` env 注入 `domain=.scsfjt.com`（登出 clearCookie 引用同常量镜像一致），否则 :3006 分流写 token_bid 跳 :3007 登录死循环、WS 直连 api-ssyc 无凭据。生产部署 env 四件套：`COOKIE_DOMAIN=.scsfjt.com`、`API_ORIGIN=https://api-ssyc.scsfjt.com`、`CORS_ORIGINS` 列全部门户子域、`TRUST_PROXY=1`；nginx 须传 `X-Forwarded-Proto/Host` 与 WS `Upgrade/Connection` 头。各门户 `PORTAL_*_URL` env 覆盖仍最高优先。注意（既有行为非新引入）：`NODE_ENV=production` 下 cookie 恒 `Secure`，`http://公网IP:端口` 直连登录会被浏览器丢 cookie——生产统一走域名 https。

### Auth & Cookie Isolation

Each portal uses an independent login session via named httpOnly cookies:

| Portal | Cookie Name | X-Portal Header | Notes |
|--------|-------------|-----------------|-------|
| 供应商门户 | `token_supplier` | `supplier` | — |
| 采购管理工作台 | `token_web` | `web` | — |
| 专家门户 | `token_expert` | `expert` | — |
| 开评标管理端 | `token_bid` | `bid` | 独立命名空间（:3006 登录分流写入）— admin/bid_host/leader/staff |
| 信息门户 | `token_public` | `public` | — |
| 水叮当助手 | — | `assistant` | No auth required |

**Key insight:** bid_portal (:3007) uses its own `token_bid` cookie (auth port-roles 体系：:3006 登录分流时非 bid_expert 角色写 `token_bid` 后跳 :3007；旧文档「共用 token_web」已过时). The bid portal's login redirects through the expert portal (:3006) login page, which sets `token_bid`.

The auth chain is `AuthGuard (global) → RolesGuard (global)`, registered via `APP_GUARD` in `AppModule`. `AuthGuard` extracts + verifies the JWT; `RolesGuard` checks `@Roles(...)` metadata. `@Public()` skips auth; `@AnyRole()` = any authenticated user（认证边界语义，非授权）。**RolesGuard 默认拒绝（2026-08-26）**：路由无 `@Roles`/`@AnyRole`/`@Public` 任一 → 403 `NO_ROLE_CONFIGURED`；新路由必须显式标注其一。排障：`apps/api` 下 `npx tsx scripts/list-uncovered-routes.ts [--json out.json]` 列未覆盖路由；CI e2e 内置 supplier 403 抽查闸。curl 调试须带 `X-Portal` 头（否则 portal 识别回退旧 `token` cookie → 401 而非 403，勿误判守卫）。spec：`water-erp/docs/superpowers/specs/2026-08-26-roles-guard-default-deny-design.md`

**Cookie resolution** is handled by `apps/api/src/auth/portal-cookie.ts`: portal is detected from `X-Portal` header → `Origin`/`Referer` port → falls back to legacy `token` cookie. This allows the API to serve multiple portals with independent sessions on `localhost` (where cookies are shared across ports).

**:3005 单设备登录（2026-08-21）**：同一账号同一时间只允许一台设备在线（同账号才互踢，同浏览器不同账号可并存）。机制 = `User.webSessionId` + JWT `sid` + tab 级 `X-Web-Token` 头：凡最终写 `token_web` cookie 的登录都轮换 webSessionId 并重签带 sid 的 token（`AuthService.rotateWebSession`）。**token_web cookie 同浏览器全局一份**——多标签页登录不同账号会互相覆盖，故前端登录后把 access_token 存 sessionStorage（`session-store.ts`），请求经 `@water-erp/client` 的 `extraHeaders` 带 `X-Web-Token`（`tokenFromRequest` 头优先、cookie 回退），各标签页携带自己的 token 互不覆盖。`AuthGuard` 校验 JWT 内 `sid === User.webSessionId`（依据在 token 内、不可靠省略头绕过），不符返 401 `SESSION_REPLACED`；无 sid 的旧 web token（来自 token_web cookie）统一失效重登。前端 `SessionWatchdog`（15s 心跳 `GET /auth/heartbeat`，已入操作日志排除）让空闲页 15s 内被踢；`session-kick.ts` 弹「是否向管理员反馈」双按钮（`.neu-btn-group` 等高）——点是 `POST /auth/security-feedback`（带本 tab 旧 token 确认反馈人身份）通知所有 admin（link 指向 `/admin/accounts`），再回登录页并预填账号密码（prefill，手动登出即清）。`token_bid` 命名空间不受影响（supplier 2026-09-18、expert 2026-09-20 已先后纳入，见下）。

**:3004 供应商门户单设备登录（2026-09-18）**：同一机制扩展到 supplier 命名空间（`rotatePortalSession`，角色↔门户互斥故与 web 共用 `User.webSessionId` 一列、零迁移）。差异：**纯 cookie，无 `X-Supplier-Token`**——同浏览器第二账号登录直接覆盖前者（用户裁定不做多账号并存）；无 sid 存量 supplier 会话同样失效重登；被踢/冻结遮罩（`session-kick.ts`）与 15s 心跳 `SessionWatchdog` 从 :3005 同款移植（反馈走 cookie 旧 token；心跳门禁用认证上下文登录态，因 cookie httpOnly JS 读不到；无 prefill）。e2e：`test/auth.e2e-spec.ts`「单设备登录」describe（自建用户不依赖 seed）。spec：`docs/superpowers/specs/2026-09-18-supplier-portal-single-session-design.md`

**:3006 专家门户单设备登录（2026-09-20）**：同一机制扩展到 expert 命名空间——专家口令=身份证号后防冒名并发登录（评标中他处登录即踢真专家，旧会话 401 `SESSION_REPLACED`）。bid_expert 角色↔门户互斥（:3006 分流写 `token_bid` 的仅限非 bid_expert，不误伤 :3007）；无 sid 存量专家会话失效重登。前端：`session-kick.ts`/`session-watchdog.tsx` 从 :3004 移植（图标井/按钮行内联——本门户无 neu-icon-well/neu-btn-group）；心跳仅挂 `(app)`/`(tablet)` 已登录布局（本门户无认证 Context）；`api.ts` on401 按 SESSION_REPLACED/ACCOUNT_FROZEN 分流遮罩，登录页自身 401 不兜底。login 路由限流 env 可调（`THROTTLE_LOGIN_LIMIT`，默认 10/min；e2e setup `test/setup-throttle.ts` 放宽）。

**账号冻结（2026-08-21）**：`User.isFrozen`（区别于 isActive=false 的未激活）。冻结账号登录返 `ACCOUNT_FROZEN`「该账号已被冻结」，存量会话被 `AuthGuard` 即时 401（`ACCOUNT_FROZEN`）。**账号管理**（:3005 系统管理 → 账号管理，admin only，路由 `/admin/accounts`，后端 `auth/account-admin.controller.ts` `@Roles('admin')` 挂 `auth/admin/accounts`）：列表/新增/删除（有关联业务数据时 409 建议冻结）/修改密码（吊销 web 会话）/修改权限(角色，防自锁)/冻结/解冻。**三合一（2026-08-21）**：账号管理页内含三 tab「账号列表 / 注册审核 / 密码审批」——侧栏原「注册审核」「密码审批」两项已删除，旧路由 `/admin/registration-review`、`/admin/password-requests` 服务端 redirect 到 `/admin/accounts`；注册待审通知 link 同步改指该页。**密码审批后端为 2026-08-21 补齐**（此前前端页面存在但后端零实现，404）：`auth/password-requests.controller.ts` + `password-requests.service.ts`——用户端 `POST /auth/password-change-requests`（登录用户改密申请，校验当前密码）、`POST /auth/password-reset-requests`（@Public 忘记密码；2026-11-23 用户裁定资格闸：仅已入库供应商 Supplier.status=APPROVED 或内部账号可申请，审核中/退回/驳回/停用/黑名单/账号不存在统一 400 `RESET_NOT_ELIGIBLE` 不落库不通知——推翻旧「不泄露账号存在性、统一受理」契约）；管理端 `GET/approve/reject /auth/admin/password-{change,reset}-requests`（批准即生效并吊销 web 会话；重置批准生成一次性临时密码 `Tmp-xxxxxxxx` 仅当次响应返回）。**资料变更审批（2026-08-24）**：个人中心所有资料修改一律走审批——`ProfileChangeRequest` 模型（payload 白名单字段 displayName/email/phone/officeLocation/company/departmentId/avatar，null=清除）；用户端 `POST /auth/profile-change-requests`（服务端只保留与当前值有差异的白名单字段，重复提交自动关闭旧申请）；管理端 `GET/approve/reject /auth/admin/profile-change-requests`（批准应用字段并站内通知申请人；审批界面以 User 当前值作旧值对照）。**`PATCH /auth/me` 已收紧为 `@Roles('admin')`**（普通用户直改资料通道封死，防绕过审批）；账号管理外层第三 tab 更名「安全审批」，内层三段：修改密码申请 / 忘记密码重置 / 资料变更。

### API

The NestJS API (`apps/api`, :4001):

- Global prefix `api`, env-driven CORS (`CORS_ORIGINS`，localhost 回退), `ValidationPipe({ whitelist: true, transform: true })`
- `helmet` 安全响应头（HSTS / X-Frame-Options / X-Content-Type-Options / CSP）在 `main.ts`；Swagger `/api/docs` **仅非生产**挂载
- `trust proxy` 由 `TRUST_PROXY` 驱动（默认 `loopback`）；登录/注册限流（`@Throttle`：login 10/min、register 5/min）
- All error responses normalized to `{ statusCode, code, error, timestamp, path }` via `HttpExceptionFilter`
- **报错出口约定（2026-11-30，台账 `water-erp/docs/报错直出用户-检查清单与修复记录-2026-11-30.md`）**：① 响应 `code` 对没自带业务码的异常按状态码给通用码（`NOT_FOUND`、`UNAUTHORIZED`…），`path` 只回路由路径、不回查询串；浏览器页面导航请求（GET 且 `Accept` 带 `text/html`——门户里 `/api/…` 直链下载、预览）出错回自包含的中文页（`@water-erp/config` 的 `renderErrorPage`），接口调用照常 JSON（判定 `wantsHtmlPage`；**新增代理失败分支同口径**）。页面按 cgzxui 规范内联样式（白瓷卡片、方向性双影、正文只有中文），页脚带「返回门户首页」链接——门户代理/转发失败时默认 `/`，接口过滤器按 Host 头拼 `//主机/` 回门户子域（`homeHref` 白名单形状校验、其余回退 `/`；2026-11-30 第三批第 6 条）。② 写进 200 响应或落库字段的失败原因走 `userFacingReason`（`common/filters/describe-exception.util.ts`）——出口闸只管 HTTP 错误响应，管不到这两类；原始异常只进日志。③ 异常消息不得夹内部枚举名、表名、字段名、角色名（阶段名取 `STAGE_LABEL`；`common/filters/exception-copy.spec.ts` 静态扫描兜底）——出口闸是「含中文即透传」，夹在中文里的标识会原样到用户眼前。④ **前端取文（2026-11-30 第三批）**：页面上要显示的失败说明一律走 `@water-erp/client` 的 `userFacingMessage(error, 兜底)`——接口错误对象取接口的中文说明，其余异常的消息含中文才保留，英文技术串回兜底。不要写 `e instanceof Error ? e.message : 兜底`（落到 e.message 的是浏览器原生报错），也不要把 message 拿去做判断（判断用 code）。
⑤ **门户转发 `/api` 的两种做法（2026-11-30 起）**：web/supplier/mobile = `src/proxy.ts`（整包缓冲，带重试梯与分档超时）；public/expert/bid/bigscreen = `src/app/api/[...path]/route.ts` → `src/lib/api-forward.ts`（**流式**，读到多少转多少，大件上传下载不占门户内存）。后者的回源失败分支同口径——连不上 502 `PROXY_ERROR`、空闲超时 504 `UPSTREAM_TIMEOUT`，接口调用回 JSON、页面导航回中文页，原始报错只进服务端日志；空闲上限是「这么久没有任何一个方向的数据流动」（expert/bid 300 秒、public/bigscreen 120 秒，不是总时长上限；请求体传完不算结束，等回包那一段同样计）。核心文件按门户各一份副本：expert 与 bid 逐字一致、public 与 bigscreen 逐字一致（访客口径文案），**改逻辑须四份同步**。仍靠 `next.config` rewrite 转发 `/api` 的只剩助手（:3008，`experimental.proxyTimeout` 120 秒）；expert/bid 的 `experimental.proxyTimeout` 300 秒现在只管剩下的 `/socket.io` 两条 rewrite。rewrite 转发在后端没起时只能回 Next 自带的英文页，要回中文就用路由处理程序转发（连接升级请求进不了路由处理程序，`/socket.io` 只能留在 rewrite）。生产域名模式下门户 nginx 把 `/api` 直接反代给接口、不经门户进程，两种做法都只影响端口/IP 访问。

**Key modules (~30 feature modules + infrastructure, all under `apps/api/src/`; only the architecturally significant ones are listed — the rest are discoverable in the directory):**

| Module | Purpose |
|--------|---------|
| `Auth` | JWT login/register/logout/me; Passport strategy; RBAC guards (`AuthGuard`, `RolesGuard`) |
| `Company` | 公司主数据 + `CompanyScopeService` 数据隔离引擎（resolveScope/filter/assertInScope/stampFor；dashboard/procurements/progress/announcements/project-management 接入） |
| `Bid` | Full bid lifecycle: projects, opening sessions, records, scoring, clarifications, supervision, archive, evaluation results |
| `Expert` | Expert sign-in, avoidance check, scoring, reports; sub-controllers: `expert.controller.ts` (expert-side), `expert-admin.controller.ts` (admin CRUD/extraction/portrait/retire) |
| `Supplier` | Supplier CRUD, review, evaluations, classifications, change records |
| `SupplierPortal` | Supplier-facing endpoints (bid submissions, downloads, profile changes) |
| `Ai` | AI-assisted bid analysis, anomaly detection, risk scoring (LLM-powered + hardcoded fallback) |
| `AiBidAnalysis` | Per-item LLM bid analysis via BullMQ queues (tender + bidder processors); jobs run in the **separate worker process** (see below), not the main API |
| `LocalAi` | **Global** foundation: `LlmService` (DeepSeek / vLLM), `OcrService`, `EmbeddingService` (RAG), `LlmOutputValidator`, `VllmMonitorService` |
| `Metrics` | **Global** 全量请求指标拦截器（Redis 分钟桶+按日接口计数，无排除表）+ worker 心跳读侧；供系统健康页真实总量/趋势/Top 榜（system-config health 端点聚合） |
| `Storage` | **Global** MinIO object-storage wrapper (`StorageService`) — shared by `Upload` and `AiBidAnalysis`; distinct from the HTTP-facing `Upload` module |
| `Announcement` | Announcements CRUD, publish/archive, bid documents (encrypted, access-controlled) |
| `Notification` | In-app notifications + `NotificationDeliveryLog` (Track A: multi-channel delivery) |
| `Upload` | File upload to MinIO (500 MB cap, 统一口径见 `upload/attachment-rules.ts`), download, delete |
| `Procurements` | Procurement project lifecycle (active module — exports `ProcurementsService`) |
| `Procurement` | Legacy procurement module (no Prisma; prefer `Procurements` for new work) |
| `ProjectManagement` | Project management endpoints |
| `TenderWrite` / `TenderReview` / `TenderSample` / `TenderHistory` | Tender-document authoring, AI review, sample library, historical-tender search. **`TenderReview` 硬依赖基础设施**（移植自 procurement，缺一即"无法使用"）：postgres 须为 `pgvector/pgvector:pg16` + `PGVECTOR_ENABLED=true`（语义/通用审查走 pgvector RAG）；`EMBEDDING_BASE_URL` 须指本机在跑的 vLLM bge-m3 `http://localhost:8003/v1` 且 `EMBEDDING_MODEL=/home/asus/models/bge-m3`（全路径，无 `--served-model-name`）（:8003 由 `pnpm dev` 链 dev:embedding 拉起，2026-11-16 起不再依赖 procurement PM2）；规则提取/CRUD 走 `@Roles('leader','admin','staff')`（与 upload/execute 对齐；原 `AdminGuard` 仅 admin 在 :3005 不可用——admin 登录后被 `portalURL` 弹去 :3007，故已放宽）。详见 memory `tender-review-infra-gotchas` |
| `Knowledge` | Knowledge base / RAG corpus backing AI features. **文件上传解析异步化（2026-11-06）**：`POST /knowledge/:id/files` 收件即落 MinIO+建 `KnowledgeFile(status=PARSING)` 返 202，解析/分块/嵌入在 BullMQ `knowledge-parse` 队列（由 ai-bid worker 进程消费）；`status` PARSING/READY/FAILED+页进度（`processedPages/totalPages`，OCR 批次粒度）、`indexed=false`=嵌入降级、`sha256` 同库去重（PARSING/READY 复用返回、FAILED 重置重入队）；FAILED 可 `POST :id/files/:fileId/retry`；检索/规则提取仅 READY。**解析严格模式（2026-11-10 生产实录）**：processor 调 `parse()` 带 `strictOcr: true`——扫描件（pdf-parse 稀疏）OCR 不可用/抛错/空结果一律抛错落 FAILED（此前宽容降级返回残稀文本，476 页扫描件 OCR 批 fetch failed 被吞、垃圾 1 chunk 误标 READY indexed=true，前端永无失败提示）；`parse()` 默认仍宽容（project-management 字段提取/tender-review 上传依赖降级梯子）。**reindex 异步化（2026-11-11 生产实录）**：同步 reindex 在 KB 含大文档（嵌入小时级）时必穿 proxy 120s 窗 → 504 而 API 循环照跑；现 `POST :id/reindex` 立即 202+后台逐文件（增量跳过 indexed=true、每文件 deleteByFileId 幂等替换、防重入守卫、后台 promise 顶层兜底防浮动 reject），`?force=true` 整库全量；前端 toast 改「已后台启动」 |
| `Audit` | Operation audit logs (`AuditLog` model) |
| `Assistant` | AI chatbot conversations & messages (DeepSeek LLM); action logs |
| `Scheduler` | Cron-only scheduled tasks |
| `Verification` | 注册场景短信验证码（@Public：send/verify/check-registration-code，供应商注册/管理端注册/密码重置；Redis 限流/冷却/原子消费）。专家端短信验证已删（2026-09-18，expert_sign_in 链路前端从未接线；BidExpert.phoneVerified 列暂留 schema 待人脸核验一并处理） |
| `Alerts` | Alert/notification aggregation for dashboards |
| `Redis` | Infrastructure: Redis caching via ioredis |
| `Prisma` | Infrastructure: global `PrismaService` singleton |
| `Common` | Shared: `HttpExceptionFilter` (normalized errors), guards, decorators (`@CurrentUser`, `@Public`, `@Roles`) |

> **LLM 调用已收口（2026-07）：** 所有 DeepSeek/vLLM 调用统一走 `local-ai/LlmService`（`chat`/`chatJson`/`chatMessages`）。`LLM_MAX_CONCURRENCY`（默认 10，进程内信号量）、`LLM_MAX_RETRIES`（默认 2，429/5xx/网络/超时指数退避，遵守 Retry-After≤8s）；**连接建立阶段失败**（ECONNREFUSED/ETIMEDOUT 等请求未发出类）另走 `LLM_CONNECT_RETRIES`（默认 4，退避 500/1000/2000/4000ms≈8-10s，零 token 成本不占模型级预算；显式 `retries:0` 才一并关闭——2026-11-20 生产 B 机对 EdgeOne 两节点间歇拒连实录）；截断类（finish_reason=length，deepseek-flash 思维链与正文共享 max_tokens）重试自动翻倍预算、封顶 65536（`LlmTruncationError` 类型化，2026-11-05；API 硬上限 393216，预算与 timeoutMs 须成对提）。历史曾散落于 `announcement-ai`、`ai/supplier-selection-ai`、`ai/ai.service`、`expert/expert-extraction-ai`、`assistant/deepseek.provider` 的直连 `process.env.DEEPSEEK_API_URL + fetch` 均已迁移

### Security Hardening (API)

- **Cookie**：`auth.controller.ts` 的 `COOKIE_OPTS` 含 `secure`（仅 `NODE_ENV=production`）、`path:'/'`；登出 `clearCookie` 镜像同 opts。
- **JWT 密钥**：`common/jwt-secret.helper.ts` 的 `getJwtSecret()` 在生产缺失/<32 字符时抛错拒绝启动；`auth`/`audit`/`user-settings` 三处 `JwtModule` 共用它（这三处的 `JwtModule.register` **非死代码**——全局 `AuthGuard` 在被守卫模块作用域内解析 `JwtService`，删了启动崩溃）。
- **存储型 XSS**：公告 `content` 写时消毒（`common/html-sanitize.util.ts`，`sanitize-html`），DTO `@Transform`。
- **TS import 约定**：tsconfig 无 `esModuleInterop`（仅 `allowSyntheticDefaultImports`）。对 CJS 函数导出包（`module.exports = fn`，如 `sanitize-html`）用 `import x = require('pkg')`——默认 import 编译成 `.default`→运行时 `undefined`。
- **投标文件密钥信封加密**：`common/crypto/envelope-crypto.ts` 的 `wrapKey`/`unwrapKey` 用 `KMS_SECRET` 主密钥加密供应商投标文件的解密密钥（per-asset data key）；`supplier-portal.service.ts` 在投递/解密时封口/拆封。`KMS_SECRET` 缺失→运行时抛 `KMS_SECRET is not configured`。投标保密性核心，勿当死代码删。

### AI Bid Analysis Worker (separate process)

`AiBidAnalysis` jobs (BullMQ, backed by Redis `:6380`) are **not** processed by the main API. They run in a standalone Nest process bootstrapped from `apps/api/src/ai-bid-analysis-worker.module.ts` (`AiBidAnalysisWorkerModule`), which registers `TenderProcessor` + `BidderProcessor` + `KnowledgeParseProcessor`（2026-11-06 起：知识库 `knowledge-parse` 队列并入本进程消费——改 knowledge/ocr 解析源码须杀 worker 重启（`pkill -f ai-bid-analysis-worker` 后重跑 dev:worker:ai-bid-analysis），会连带中断进行中的 AI 分析任务，已知代价）. It is deliberately **not** imported by `AppModule`.

```bash
pnpm --filter api dev:worker:ai-bid-analysis   # build + run the worker
pnpm --filter api start:worker:ai-bid-analysis # run the pre-built worker
```

**2026-09-10 起 `pnpm dev` 已自带 worker**：根 `dev` 脚本并发启动 `dev:ai-worker`（sleep 20 错峰后 `nest build && node`，避免与 API 首次编译同写 dist/）。单独启动命令仍可用。

> **Operational gotcha:** worker 不带 watch——改 `ai-bid-analysis` 源码后，`pnpm dev` 里 API `--watch` 重启**不会**带动 worker，需杀掉 worker（`pkill -f ai-bid-analysis-worker`）后单独重跑上述命令（concurrently 不会自动拉起退出的命令）。Re-running analysis creates new jobs — don't rely on a stable `jobId`.

> **长文档与失败原因（2026-12-01）**：①把整份文档送进模型的调用点都在 ai-bid-analysis 里——招标条款提取（单发与分块）、条款比对、标书关键信息四处，调用前都过 `ai-bid-analysis/utils/token-budget.ts` 的闸（前三处 `assertInputWithinBudget`，标书正文在 `bidder.processor` 按同一口径 `estimateInputTokens > MAX_INPUT_TOKENS` 超限跳过）；**新增同类调用照此接入**。②招标条款提取已按页分块：每块最多 80 页 / 48,000 字、相邻块重叠 3 页、合并去重并把跨块的半句并入；提示词版本按内容哈希记在 `aiProvenance`。③数字版 PDF 逐页切分，文字不足 100 字的页交识别服务补——混排文件（专家自定义抽取、得分点提取、AI 分析）从此依赖识别服务可用，不可用时前两条回 503、分析任务记失败原因。④失败原因走 `failureReasonFor`（模型服务错误按类型归类，不解析报错文字），落任务/结果行的 `failureReason` 列，在 :3006 辅助评标与 :3007 进度卡显示；重新分析、重试会清空它。⑤存量项目「重新分析」不重提条款，但会重新识别采购文件补出逐页来源（入队带 `rerun`，失败或空正文时沿用已存正文不失败）。⑥`AI_TENDER_EXTRACT_CHUNK_PAGES=0` 回到整份单发提取（只作开/关，见 `docs/ops-scaling.md`）。

> **价格分口径与先比对后评分（2026-12-02）**：①AI 价格分跟项目评标办法走——口径判定在 `ai-bid-analysis/utils/price-score.ts`（`resolvePriceScoreBasis`：配了公式走官方 `PriceFormulaService`；评标办法或采购文件提取结果是最低价类按最低评标价法；明确选了综合评估法又没配公式的不看采购文件文字；其余维持「报价偏离平均价」估算），「有没有配公式、实际生效办法」复用 `@water-erp/shared` 的 `resolvePriceFormulaType`/`deriveEvaluationMethod`；报价取开标记录（`resolveOpeningAmountUnitMap`+`parseAmountToWan`），首轮与收尾重算共用 `BidPriceScoreService.scoreGroup`（一家各价格项的满分一起交给它：合计按官方算法算，再分摊到各项），依据落 PRICE 评分项 `priceBasis`。**资格与价格各管各的**（用户裁定：AI 自己判的资格不通过照常算分、照常进基准，只在名次上排最后）。**价格基准的取数范围与报价来源（2026-12-02 用户裁定，推翻此前「判废的单位照常进基准」「认不出开标记录报价时退回关键信息报价」）**：可评供应商与 :3007 官方预览、官方结果生成是同一组四个条件（解密成功、未撤回、开标已确认、没有被标记废标 `bidValidity`）——废标标记由评标委员会表决不通过票过半、主持人手工标记、异议裁决、生成评标结果时写入，AI 只读这一个状态、不读专家的分数与票数；被标记废标的单位不进基准，自己的价格分照算。**报价来源二选一**：有任一可评单位认得出开标报价，基准就只认开标记录，认不出报价的单位**不计价格分**（价格项 0 分，理由与计算依据写「开标记录里没有这家可识别的报价，未计价格分」`PRICE_NOT_COUNTED_REASON`，不带模型写的报价分析；报告的结论、报价分析、评分方法都不算它——结论里不参与「报价最低」，各家都未计时评分方法写「按评分标准逐项评分」；判断走 `isPriceNotCounted`）；全都认不出才整体退回关键信息报价。与官方结果仍会不一样的：超限价的单位官方判废并剔出基准、AI 不判废（报价仍进基准，依据里写明）；不在基准里的单位自己的价格分 AI 照算；收尾重算在可评报价不足 2 家时不跑。**AI 辅助评标与专家评标相互独立**（2026-12-02 用户重申：互不干扰、互不参考）——AI 只写自己的五张表（投标分析结果、分析任务、分析报告、条款一致性结果、文件登记），不读专家评分、表决、评标结果，不发通知、不写监督日志；专家评分与官方结果不读 AI 的表。AI 读到的评标阶段输入只有一处：上述废标标记（招标条款提取曾并入已回复的澄清答疑，**2026-12-02 用户裁定去掉**——澄清是评委或主持人在评标中对某一家投标文件的提问，不是对所有供应商的采购要求，并进来会让甲家的答复变成乙家的比对依据，也和这条独立原则冲突；现在 `tender.processor.ts` 只送采购文件本身、不读澄清表，`extractChunked(pages, taskId, onUsage)` 少了中间那个参数，**勿再加回来**——采购文件的澄清、补遗要走采购文件附件；存量任务已提取的条款不重提）；**给 AI 分析新增读库前先对一眼这条**。专家门户的「系统已标记废标」标签（同日用户裁定）只作展示、不进分析，接口与共享类型都没改：「系统有没有标记废标」取评标页实时维护的废标名单（`invalidSupplierIds`——进页面时从供应商行的废标标记初始化，之后随废标变化推送增删，与打分页置灰是同一份），经辅助评标面板传给合规门横幅与跨供应商对比表，按 `apps/expert-portal/src/lib/assist-gate.ts` 的 `showSystemInvalidMark` 显示——**系统已标记废标、且 AI 自己的结论是「不通过」才显示；AI 没判不通过的不显示**（「不通过」即 `qualificationStatus`，资格类或响应类没过都是它），AI 侧不因系统标记改判、改名次、改报告结论；报告（DOCX、报告 JSON）不带这枚标签（分析完成时的快照，那时通常还没有废标标记）；接线由读源码的单测守着。**别改成按请求从接口取废标标记**——专家停在辅助评标页时别人投票判废或撤销，按请求取的会滞后或残留。②条款比对在评分之前，资格与★条款的比对结果经 `fillPrompt` 进评分提示词；审查项 `pass` 三值（`null`=待核对）、`starredResponse.pending`、`allMet` 由程序按 `unmet` 得出；`resolveQualification` 吃 `gateFailures`（审查项判不通过 → 资格不通过；只往这一个方向走，不回头改审查项——用户裁定）。③排名先后只有 shared 的 `sortAssistRanking` 一份（报告与专家门户共用）。存量结果不回填，重新分析后生效。

> **报告入库、重新生成报告与价格项的模型文字（2026-12-02，2026-12-03 修订）**：①收尾生成报告时的文件登记按对象键 upsert（`reports/${taskId}/ai-bid-analysis-report.docx` 对应的 `FileAsset.key` 唯一）——「重新分析」只删报告行与结果行、不删文件记录，此前用 create，第二次起必撞唯一键，报告的登记与入库被吞成一条告警（文档已经覆盖进对象存储，库里的报告行只剩串通检测那一段），任务却仍显示「分析完成」。**勿改回 create**。报告这一步出错不再静默：任务置 `COMPLETED_WITH_ERRORS`、原因落任务行 `failureReason`（`failureReasonFor(e, '分析报告生成', 兜底)`），进度聚合带 `anomaly.reportFailed` / `reportFailureReason`（仅任务已结束时有值），:3007 进度卡显示这一行原因（出哪个补救按钮只有 `apps/bid-portal/src/lib/ai-card-actions.ts` 一处规则）。收尾的价格重算、横向对比评分、串通检测三步出错仍只告警（未改）。**报告单独没生成时可「重新生成报告」**（2026-12-03 用户提出）：`POST /bid/projects/:id/regenerate-ai-report`（同步、秒级；四个内部角色，与「重新分析」「单家重试」同族）——只用各家已入库的分析结果重拼报告文档，**不调模型、不重读标书、不改任何一家的分析结果，所以不看专家评标进度**（专家开始打分后「重新分析」被挡 `EVALUATION_IN_PROGRESS`，这条路仍可用）。闸：项目在评标阶段、任务已结束、各家都到终态、报告确未生成（**以任务行有没有原因为准**——任务行有原因、报告行还留着上一轮文档编号的也能修）、完成的家 ≥2 家；成功清任务行原因、置回「分析完成／部分完成」，出错把原因写回任务行并回 500 带那句中文原因（审计只记成功，监督时间线成败都记）。拼报告 → 出文档 → 存对象 → 文件登记 → 报告行这一段只有 `AiReportWriterService.writeReport` 一份（`services/ai-report-writer.service.ts`），**分析进程收尾与这个接口共用，勿各写一份**；任务行的更新带「仍是结束态」的条件（与「单家重试」并发时不把进行中的任务改回结束态）。进度卡：报告失败是唯一的异常（没有失败或卡住的家、没有别的停摆）→「重新生成报告」替掉红字「重新分析」，蓝字「重新分析」保留作全量入口；混合情形照旧走红字「重新分析」与「重试所选」（那两条路收尾时会顺带重写报告；混合情形直接调接口是允许的，用已完成的那几家、与收尾同口径）。报告没生成的兜底原因不说「请重新分析」（那句话显示在卡片上，不该把人引到会清空全部分析结果的那条路），说「系统出错，请稍后重试；持续失败请联系系统维护人员」。**存量残缺也认**（同日评审补充）：2026-12-02 之前收尾出错只告警、任务行不留原因，任务显示「分析完成」而报告行没有文档——`getAiAnalysisProgress` 对「任务已结束、任务行没留原因、完成满 2 家」多查一次报告行的文档编号，没有就算报告没生成（原因留空，卡片用兜底那一句「分析报告未生成」，入口随之出现）；完成不足 2 家不算（收尾本来不出报告），任务行有原因时不另查。写报告的服务自己再查一次「够 2 家」（调用方查完到动手之间结果可能被「重新分析」清掉——不足就不出报告、不留半截登记；这个数只有 `AI_REPORT_MIN_COMPLETED_BIDDERS` 一处），**同一任务的两次写在进程内排队**（键与文件登记都是同一个，交错着写会让登记的指纹与存储里的文档对不上、归档导出核对时报不符）；跨进程的同时写靠任务状态挡在调用方（报告在写的时候任务还没到结束态）。②价格评分项里模型写的文字（理由、证据、报价策略 / 偏离度 / 价格风险）怎么出，只有共享包 `priceItemText` 一份（`packages/shared/src/ai-price-item-text.ts`，用户裁定）：**分数由程序按评标办法算的两种口径都不显示，只留计算依据**：配了价格公式（`priceBasis.kind='project_formula'`）与没配公式的最低价类办法（`lowest_price_rule`，2026-12-03 用户同意）；只有报价偏离平均价估算与没有依据的旧结果照常显示，但理由那一行标明「报价分析（仅供参考）」、证据不带「证据」标题。程序写的理由（按什么算的、未计价格分、报价一致性冲突）与其它评分项不变。判「模型写的」＝评分项带 `priceAnalysis` 对象（分析进程只在模型返回报价分析后挂它；理由与其中正文相同才算模型写的理由，否则是程序写的）。报价一致性冲突的价格项由程序定（0 分），冲突覆盖时连模型写的那一层一并去掉（没有计算依据，出字规则认不出该不该隐）——价格分是程序按评标办法算的，模型对报价另写的那段话与分数没有对应关系。报告文档与专家门户评分条都走它，**新增价格项文字的出字面照此接入，别自己拼**。存量报告不回填，重新分析后生效。

### ENV Configuration

`apps/api/.env` (the only `.env` file in the project):

```
DATABASE_URL=postgresql://water_erp:water_erp_dev@localhost:5432/water_erp
JWT_SECRET=...                     # 生产 ≥32 字符，否则拒绝启动（common/jwt-secret.helper.ts）
SMS_DEBUG_BYPASS=true              # Skip real SMS; auto-verify with code "123456"
SMS_PROVIDER=rongyida              # 验证码短信现役通道=融易达（2026-10-27 切换并真发验证通过）：无模板自拼全文、sign=md5(appid+mobile+msg+appkey) msg 原文；签名=四川省水利发展集团（平台报备口径无「有限公司」后缀，以 -11 回执可用签名列表为准）；**阿里云通道当日整体退役**（AliyunSmsProvider/ALIYUN_SMS_* 全删，无回退）；新机器密钥分发：`bash env/apply-sms-env.sh`（RYD_APPID/APPKEY 在 env/sms-rongyida-keys.enc AES-256-CBC 加密件，口令非 git 渠道）；env 改动须重启 API（provider 构造时解析）；排障 -3 IP 未绑/-4 sign 错/-11 签名未报备/-13 条数用尽；业务通知轨 sms.channel.ts **已接融易达现役**（2026-10-27 742e3a71，成品全文直发+自动前置【签名】，失败即 failed 留痕不兜底；通知正文>70 字按 67 字/条多段计费）
CORS_ORIGINS=https://erp.example.com,https://supplier.example.com  # 生产真实域名；未设→仅 localhost
TRUST_PROXY=1                      # 生产反代后信任一跳；默认 'loopback'
COOKIE_DOMAIN=.scsfjt.com          # 生产域名部署必设：跨子域 cookie（:3006 分流写 token_bid 跳 :3007、WS 直连 api-ssyc 带凭据的前提）；未设=host-only（dev/IP 端口访问语义不变）

# ── 基础设施 ──
REDIS_URL=redis://localhost:6380   # BullMQ + ioredis；API 与 ai-bid worker 都读它（缺省回退 localhost:6380）
OCR_SERVICE_URL=http://localhost:8110  # OCR 微服务（services/ocr，dev 链 :8110，本机 .env 已显式设置），local-ai/OcrService 消费（后端内部依赖，浏览器零直连，无需域名）；生产分机部署（2026-10-26）：http://10.60.14.14:8100（生产 .env 设此项，B 机容器内 8100 口径）；代码缺省回落 localhost:8110（ocr.service.ts，2026-11-16 与 dev 链同口径；生产恒显式设置不受缺省影响）
KMS_SECRET=...                     # 信封加密主密钥：见下方「投标文件密钥信封加密」；生产必填，空则抛错
FIELD_ENC_SECRET=...               # 敏感字段国密加密主密钥（PII sm1: SM4-CBC+HMAC-SM3，等保+密评 2026-10；生产缺失/<32 拒绝启动；dev 回退固定钥；FIELD_ENC_SECRET_OLD 轮转旧钥）
# BID_DUAL_ENVELOPE（2026-12-04 彻底移除，本地票 136m：服务端投递入口同步拒收 dual-v2、仅接受 dual-v3，代码中不再读取此 env）；CA_SUPPLIER_V3_ENABLED（已删除 2026-12-02：开关与 v3Enabled() 一并移除，env 若残留此行不起作用）
UPLOAD_SERVER_SEAL=true            # 通用上传服务端密封（2026-10-12）：qualification/profile/general/contract_document/framework_document/performance_report 类目 AES-GCM 密文落 MinIO、DEK 经 KMS 包裹挂 FileAsset.sealedKey；false=应急明文回退；存量补封/密钥轮转见 scripts/seal-existing-uploads.ts 与 docs/crypto-key-rotation-runbook.md
TRUSTED_CA_DIR=...                 # X.509 链校验信任锚目录（PEM/DER；空=跳过链闸，mock 兼容期默认空；真 CA 根证书落此即启用，apps/api/src/common/crypto/x509/）
CERT_CHAIN_ENFORCE=true            # 链闸失败语义：默认拒绝；false=告警放行（灰度）
CERT_POP_REQUIRED=false            # mock 轨（无 rawCert）PoP 强制开关；rawCert 轨恒强制
ADMIN_KEYSTORE_DIR=...            # 管理方加密证书私钥落盘目录（默认 apps/api/.data/admin-keystore；轮转后旧 adminCertId 私钥仍按 id 定位）
VECTOR_DATABASE_URL=postgresql://... # 可选：向量检索独立库（金仓/国产化形态配 sidecar：docker compose --profile vector-sidecar up -d pgvector @:5434；缺省回退 DIRECT_URL→主库；迁移走 scripts/db-migrate-kingbase.sh）

# ── AI / LLM ──
DEEPSEEK_API_URL=https://api.deepseek.com   # 多数模块直接 process.env 读取，未走 LlmService（见模块表后注释）
DEEPSEEK_API_KEY=<key>             # Required for AI assistant + bid analysis
DEEPSEEK_MODEL=deepseek-v4-flash
DEEPSEEK_BASE_URL=...              # 可选别名，仅 local-ai/LlmService 读取；其余模块认 DEEPSEEK_API_URL

# ── 操作日志（OperationLog 拦截器，apps/api/src/operation-log）──
OPERATION_LOG_ENABLED=true          # 总开关；设 false 停用记录
OPERATION_LOG_EXCLUDE=              # 不记录的路径（逗号分隔，支持 /regex/）；务必加入高频轮询端点，否则日志膨胀
OPERATION_LOG_BODY_MAX_KB=4         # 请求体脱敏后截断阈值（KB）
OPERATION_LOG_RETENTION_DAYS=180    # 保留天数；@Cron 0 4 * * * 清理
```

> **生产启动守卫：** `NODE_ENV=production` 时，`JWT_SECRET` 缺失或 <32 字符 → 应用拒绝启动。反代后还须设 `CORS_ORIGINS`（否则前端跨域全挂）与 `TRUST_PROXY`（否则限流/审计 IP 失真）。

### WebSocket / Real-Time

The API uses `@nestjs/websockets` + Socket.IO for real-time bid opening (开标大厅). The bid portal connects via `socket.io-client` to receive live decrypt status updates and countdown timer events.

**握手鉴权与入会时序（2026-11-25）**：`bid.gateway.ts` 的 `handleConnection` 是异步鉴权（验签；带会话编号的令牌还要查库对账），而客户端一收到 connect 就会发 `join:project`。连接一开始（第一个 `await` 之前）把鉴权 promise 挂到 `socket.data.authReady`，`handleJoinProject` 先 `await this.awaitHandshakeAuth(client)` 再读身份——**新增「连接后立刻可能到达」的消息处理必须同样先等它**，否则会被判 UNAUTHORIZED，而且是静默的：连接不断、界面仍显示已连接、却收不到项目房事件。入会处理本身也是异步的（等鉴权、查库）：客户端可能在等待途中断开，那时断开回调已经跑过，之后再登记在线或进房就成了永远没人清的「在线」残留——`handleJoinProject` 每处 await 之后、登记或进房之前都判连接仍在（`closedDuringJoin`，2026-11-26 独立审查 M-1），**新增 await 或登记点照此补判**。前端四门户 hook 的入会带应答并对 UNAUTHORIZED 重试（各门户 `src/lib/ws-join.ts`，四份逐字一致）。**鉴权不过时服务端直接断开连接、不给入会应答**（Nest 适配器对已断开的连接丢弃应答）——hook 另在 disconnect 里给「连上却从未入会」的连接计一次失败（`onDisconnectedBeforeJoin`，客户端自己断开的不计），连续 3 次停止自动重连、状态停在已断开（2026-11-26 独立审查修复：此前工作台面板在会话被顶后每秒重连不停，实测 20 秒 20 次；数据库/Redis 不可用约 3 秒同样会停，恢复后需切回标签页或手动重连——勿按断开原因的字样筛，轮询传输下原因不固定）。失败计数按一次订阅计：换项目、面板关了再开会从头记（hook 订阅 effect 里归零，同日 M-4）。专家门户桌面评标页与平板评标页都有连接状态提示条和「重试」（两页同款，改一处同步另一处，同日 M-5）。主持人 `token_bid` 不带会话编号、握手不查库，本就不受影响；通知与聊天网关不靠客户端入会，不在此约束内。

### Bid Stage State Machine

```
DOWNLOAD → SUBMIT → OPENING → EVALUATING → ARCHIVED
```

**单向棘轮（2026-07 弱化，`bid/bid-state.ts`）**：只许前进、**允许跳步**（DOWNLOAD→OPENING、OPENING→ARCHIVED 合法），同阶段幂等；回退或离开 ARCHIVED 抛 `ConflictException` (409)。阶段是**单向进度标记而非逐级许可**——实质准入闸门下沉到端点业务前置（投递 = OPENING 前 + deadline 未到 + 已发布招标公告；解密 = OPENING + 解密窗口内）。人工流转按分工 v3（2026-08-13）：按时开标 :3005「开标确认」面板、启动评标与评标中流标 :3007、完整归档 :3005（闸门=签字闭环+评标回流已生成）。:3007 在 OPENING 阶段内写开标会话并持有「完成开标·资料移交」（`POST /bid/projects/:id/complete-opening`：开标文件包（JSON + SHA-256 指纹）存 MinIO、FileAsset 挂到会话并回传 :3005，幂等、不改 stage，**不作为启动评标的前置闸门**）。水叮当助理的归档动作经用户确认后复用同一 archiveAll 路径，是面板之外唯一的流转入口。例外：删除公告会解除公告↔项目关联——DOWNLOAD/ABORTED/ARCHIVED 三态仅解关联（不重置阶段、不级联销毁开标/评标产物）；SUBMIT+ 已被 409 `BID_IN_PROGRESS` 禁令拦截（见「公告删除规则」）（`announcement.service.ts`，终审裁定 2026-08-21）。
**PMI 归档闸（2026-10-19，TP-2026101901 谈判采购001 实例）**：PMI「完成项目」（`POST /project-management/:id/complete`）与投标侧完整归档是**两扇门**——PMI 归档只写 PMI.status=ARCHIVED，曾对关联 BidProject 零检查零联动，投标侧永卡活动态（专家门户「已完结待归档」、供应商端流程条僵尸滞留，且 BidArchiveItem 证据链永不生成）。现已在 `completeProject` 加闸：关联 BidProject 处 DOWNLOAD/SUBMIT/OPENING/EVALUATING 任一活动态 → 409 `BID_IN_PROGRESS`（终态 ABORTED/ARCHIVED 放行，流标后归档不受阻）；文案引导先走「开标确认」面板 `archive-all scope=full`。同源闸=公告删除 BID_IN_PROGRESS；终止路径的下游联动流标（terminateProject 下游联动①）不受影响。**联动②语义升级（2026-11-16 用户裁定）**：项目终止时关联公告（relatedProjectCode 命中，PUBLISHED/DRAFT）自动移入回收站（HIDDEN+metadata.recycle 快照+历史 HIDE，与 applyRecycle 同构、同事务）——替换旧「PUBLISHED→ARCHIVED 下架留痕」；DRAFT 一并收是竞态教训（2026-11-16 实录：发布与终止并发，status:PUBLISHED 过滤漏掉发布瞬间仍为 DRAFT 的公告，SWHI-JJ-2026111602 公告照常公示）。**同日二段裁定（终止后未发布公告直接进回收站）三层收口**：①终止事务后补扫（事务进行中并发提交的漏网件再收一轮，best-effort）；②发布闸——announcement.update 转发布时命中已终止 PMI（relatedProjectCode 直配或经 BidProject 桥接，仅认 PMI TERMINATED、开标前流标 ABORTED 不在此闸）→ 公告移入回收站（by=系统（项目终止联动））+ 409 TERMINATED_PROJECT；③create 即时发布同闸、建行前拒绝不留孤儿。定时发布走 update 同闸（scheduler P0-2 收口红利）。存量脏数据修复=对卡住项目补调正门 archive-all（闸门满足即成功，PMI 已 ARCHIVED 不受扰动）。同闸已下渗阶段推进（同日 09d8926c）：updateStage 对尾段阶段（开标评标/定标/合同/直接采购备案表，`BID_TAIL_STAGE_KEYS`）完成前校验同轮关联 BidProject 已终局——「归档解锁定标」的正门是 archiveAll→syncPmStage（自动置本阶段 COMPLETED 并推进指针），手工 PATCH/补录不得越过。专家门户报告确认后的分组改「已完成评标」（原「已完结待归档」），副文案注明等待归档文书无需专家操作。
**旧轮「开标评标」只读回看开标确认（2026-12-07 用户裁定+独立审查收口，spec docs/superpowers/specs/2026-12-07-pmi-past-round-bid-confirm-readonly-design.md）**：流标再采后旧轮步骤整体锁定（2026-10-23 统一流）曾使开标确认面板对旧轮零入口——现旧轮「开标评标」已完成卡有「查看开标确认」入口（对齐 U1「查看评分标准」先例，不受非创建人只读限制），`BidConfirmPanel` viewOnly 态全区块展示（导出/下载保留）、修改入口收起（含档案清单对标卡批量登记、唱标字段卡工具行——「存为模板/管理模板库」不受阶段锁禁用须按 readOnly 整行收起）、不回写 PMI 基本信息、不走 ensure 懒建、ARCHIVED 旧轮不与「已开标」横幅并排。后端硬闸 `bid/bid-past-round.util.ts` `assertBidProjectNotPastRound`（BP 挂 PMI 且 round<currentRound → 409 `PAST_ROUND_READONLY`；无 PMI 挂载放行、BP 不存在静默归调用方错误契约）接入 11 处（读源码绊线钉住）：updateProject（**providedAnyField 按 `!== undefined` 判「提供」**——写侧 spread 同口径，null PATCH 会清列值，原 `!= null` 判定使全 null PATCH 绕阶段锁+旧轮闸+ARCHIVED 不可变锁）/archive-all/opening-field-config/archive-transfer/archive-manual-item/award-letter deliver/sunshine push/**reopenFromAborted**（旧重启路径端点存活，穿闸=建撞轮 BP+清当前轮 PMI 五列）/updatePriceConfig 与**评分标准全家**（ABORTED「流标重启前修正」窗口仅指当前轮；score-items 收敛在 assertScoreItemsEditable 单一 choke point 含 tx 复查径）/assignHost。**显式豁免**：swap-expert（终态已被 EXPERT_SWAP_LOCKED 双保险）、bond-return/bond-ledger（流标退旧轮保证金合法收尾）。**「其余端点靠阶段状态机天然挡住」不成立**——ABORTED 敞开的修正窗口类端点不天然挡，新增对旧轮终态仍可写的端点必须过同一把闸。
**收尾窗口写路径冻结口径（2026-10-19 审计，五提交 09d8926c…14c72503）**：报告确认（专家个人评审）/评标结果生成（价格）/PMI 归档（项目本体）三个冻结点之后的写路径全部上闸：
- 专家侧个人评审写端点全锁——提交评分/评分草稿（空清豁免）/核对/条款标注 → 400 `SCORE_LOCKED`，`confirmReport` 重复确认 → 409 `REPORT_ALREADY_CONFIRMED`（重盖章+重复监督日志绝迹）；动议表决/异议工单/澄清应邀答复/回避申报/组长末签/电子签名/评标室口令为法定过程与签字链动作，**保持开放勿再加锁**。
- 多轮报价双闸——`submitQuote` 补项目阶段闸（OPENING/EVALUATING，镜像 createRound）与结果冻结闸：既有 `BidEvaluationResult` → 409 `RESULTS_FROZEN`（迟到报价永不同步 syncMultiRoundPrices、与中标通知书脱钩）；`createRound` 同闸（结果生成要求全部轮次 closed，事后新轮即错配）；数据修正流程清零结果后自然放行。
- PMI 写端点群 8 处前置 `assertPmiMutable`（status≠ACTIVE → 409 `PMI_NOT_ACTIVE`，文案分已归档/已终止/回收站）：`updateStage`/`reopenStage`（开标锁只护 BID_EVALUATION 之前，尾段曾裸奔）/`addStageAttachment`/`deleteAttachment`/`updateExtractedInfo`/`saveAttachmentParagraphs`/`saveAttachmentHtml`/`replaceAttachmentWithText`——归档数据不可扰动（DA/T103 更正走重新归档流程）；`aiPolish`（纯文本变换无落库）与 tender-draft 草稿（编写态工件、不入归档材料）不受限。
- 审计核过守卫齐全（勿重复排查）：供应商撤回与售疑（DOWNLOAD/SUBMIT）、澄清答复（EVALUATING+待回复+寻址本司）、开标确认（OPENING+记录状态机）、主持端唱标录入（OPENING+已确认记录禁覆盖 H11）、专家 esign（signStatus PENDING 状态机）、邀请婉拒（ALREADY_CONFIRMED）、结果重生成（SIGN_PACKET_CLOSED）。
截标↔开标 10 分钟规则（2026-08-21 定 24h；**2026-10-16 用户裁定正式改为 10 分钟**，与《招标投标法》第34条偏离留痕加巨；**2026-11-18 用户裁定：延时开标恒 align——截标随最新开标时间重算（新开标−10min），推翻 2026-11-10 frozen「截止已过仅推迟开标、截止不动」分档**；updateProject 时间写路径已无 frozen 分支，modeFor 仅剩 util 定义）——常量 `BID_DEADLINE_BEFORE_OPENING_MS`（packages/shared）、校验 util `apps/api/src/bid/opening-deadline.util.ts`、存量迁移脚本 `apps/api/scripts/align-opening-deadline-24h.ts`（注意：现运行会把存量 deadline 对齐到 10 分钟口径）。

### File Uploads (MinIO)

`POST /api/upload?category=...`（单文件统一 500MB，2026-11-05）, `GET /api/upload/files/:id`, `DELETE /api/upload/:key`. Files stored in MinIO, metadata in `FileAsset` model. 双信封新轨类目（2026-08）：`bid_inner_ciphertext`（解外层产物 C_inner，归属链=`SupplierBidSubmission.innerAssets`）与 `bid_decrypted`（供应商解密上传明文，归属链=`decryptedAssets`）——下载授权按 submission 四列+两 Json 列反查（C_outer 本人下载拒收、C_inner 成员放行、bid_decrypted 指派给 SUCCESS 家/staff/专家）；`bid_inner_ciphertext`/`bid_decrypted`/`bid_document` 三类目删除硬保护（永久不可删）。

**multipart 文件名 latin1 铁律（2026-11-13）**：multer 2.2/busboy ^1.6.0 栈对普通 `filename=` 参数恒以 latin1 形态交付 `file.originalname`（浏览器/undici 的原始 UTF-8 中文名必变 `æŠ€æœ¯`，ASCII 无恙）——**任何新的 multer 上传端点写 `originalName` 前必须过 `common/filename-encoding.util.ts` 的 `normalizeMultipartFilename`（条件式安全版）**；勿用无条件 `Buffer.from(s,'latin1').toString('utf8')`——对 `filename*` 扩展参数来的干净 UTF-8 名会二次毁伤（bid-document.service 注释曾踩过认知）。沿革：2026-07-16 曾修 /upload 等三处（97dea7740），2026-11 dual-v3 `ca/encrypted-asset.controller` 漏接复发（生产专家端标书获取乱码，#150 反显真实名后暴露）；存量修复脚本 `apps/api/scripts/fix-filename-mojibake.ts`（dry-run 默认、--execute 回填）。

> **Office 转 PDF 不经 shell（2026-11-24）**：`common/office-to-pdf.util.ts` 的 `convertOfficeToPdf` 已改异步——`execFile` 数组参数、临时名固定 `input.doc|docx`（扩展名永远是 doc、docx 两个常量之一，不取文件名片段）、每次转换独立 LibreOffice 配置目录、进程内并发上限 2（两槽都忙最多等 5 秒即降级 `null`）。新增调用点必须 `await`；评审见 `execSync` 或字符串拼接命令一律拒。
> **Office 转 PDF 审查跟进（2026-11-25）**：①每一种转换失败都打一条带原因的 `console.warn`（`[OfficeToPdf]` 前缀，文件名转义后才进日志）；②并发上限**不可按调用方覆盖**（`limits` 只放开 `slotWaitMs`/`convertTimeoutMs`——槽位池是进程级的）；③开评标现场两条路径（开标记录签字页 `opening-sign.service.ts`、评标签字包 `bid-sign-packet.service.ts`）传 `ONSITE_CONVERT_OVERRIDES`（等槽 30 秒）——:3007 经自身的流式转发回源（`src/app/api/[...path]/route.ts`，空闲上限 300 秒，2026-11-30 起取代 next.config rewrite），没有 :3005 代理那 15 秒超时，而在这两处降级是永久性的；④专家端预览 Word 采购文件（`expert.service.ts`）与 `document-parser` 的 `.doc` 取文均已并入同一时限，全库已无同步的 LibreOffice 调用（`expert.service.spec.ts` 起转换一律桩 `convertOfficeToPdf`，勿再桩 `execFileSync`）；⑤PMI 附件落盘文件名的扩展名已收口（`docx/file-utils.ts` `sanitizeFileName`：只取开头 1–8 位字母数字），按 `persistUploadedFile` 拼法落盘的键必过「引用采购文件」源键闸（`common/attachment-key.util.ts`）。

> **公告附件与公开投影（2026-11-30，审计第 5 处）**：①挂载收编——`POST /announcements/:id/attachments` 只收「`category=announcement` + 本人上传 + 未被 `announcementAttachments/bidDocuments/chatMessages/expertMemos/archiveMeta` 任一引用」的文件记录（`announcement/attachment-adoption.util.ts`），否则 400 `ATTACHMENT_ASSET_NOT_ADOPTABLE`（记录不存在仍 404 `FILE_NOT_FOUND`）；**`AnnouncementAttachment.fileAssetId` 另有唯一约束**（2026-11-30 用户裁定，迁移 `20261130210000_announcement_attachment_fileasset_id_unique`）作数据库兜底——并发撞上同样回这个 400；**部署这条迁移前「同一文件记录挂了多条公告」的行数必须为 0**（核对语句在 `docs/superpowers/plans/2026-11-30-audit-batch1-05-announcement-attachment-public-projection.md`「上线前只读核对」③；不为 0 先在管理页解挂——迁移不删行），否则 `CREATE UNIQUE INDEX` 失败、整次 `migrate deploy` 中止；②删除挂载只在文件确属这条挂载独占时才删对象与 `FileAsset` 行，他类目挂载与仍被别的业务引用的只解挂；③类型只认内容——`upload/file-content-policy.ts` 的 `detectMimeByMagic`（pdf/四种图片/doc/docx/xls/xlsx/zip，识别不出 null）：下载时再识别一次，**只有 pdf 与四种图片内联**，其余 `attachment` + `application/octet-stream`，恒带 `nosniff`，长度取对象实际大小，对象不在回 404 `FILE_MISSING`——**别再按行内 `mimeType` 设下载响应头**；④公开端四个出口（`publicList`/`getPublic`/`supplierList`/标题壳）统一走 `announcement/public-projection.ts` 白名单投影：顶层 16 个字段、`metadata` 45 键（两门户字段表 41 键 + 表外直接读取的四个键 `downloadPeriod`/`objectionContact`/`newOpenTime`/`newDeadline`——后两个是存量补遗的调整后开标时间/递交截止，补遗字段表 2026-12-08 改读 `openTime`/`deadline` 后由两门户详情页兜底读取——公开门户是 `apps/public-portal/src/lib/announcements.ts` 的 `withAddendumTimeFallback`（首页轮播卡的 `extractDeadline` 同日一并回退 `newDeadline`），同日补上；此前只有供应商门户详情页与 :3005 公告详情有这一步，存量补遗在公开详情页这两行整行不显示）、标题壳只出 `projectCode`/`deadline`、`supplierList` 另带顶层 `visibility`；管理端接口不变。**门户新增展示字段须先加白名单**（`public-projection.spec.ts` 读两门户源码做契约，门户字段表加了键而白名单没加会红）。**FileAsset 新增关系字段时 `attachment-adoption.util.spec.ts` 的守卫会红**——回 `attachment-adoption.util.ts` 登记并在 `countReferences` 补查，否则被新关系引用的文件会被当成「没人用」。e2e：`test/announcement-attachment-public.e2e-spec.ts`。**`POST /announcements/:id/attachments/from-object` 已于 2026-11-30 下线（勿恢复）**——公告附件一律经上传口登记；向导「引用采购文件」建的是招标文件（`bidDocumentService.attachFromObject`），是另一条路径、不受影响。两份定稿快照（仓库根报价附录 B、2026-10-08 第三方测试交底附件的 API 清单）仍列着该端点，未改。

> **建项目附件只认记录 id（2026-12-02，审计第 2 处）**：①解析入口 `extract-initiation`/`extract-demand` 落盘即建一条暂存 `Attachment` 行（项目/阶段为空，返回的 `attachment` 只有 `id/fileName/mimeType/fileSize`、不带存储键）；`POST /project-management` 的四个附件字段只收 `{ attachmentId }`（`createdById` 已删，创建人取登录人），事务内按「本人上传且未挂项目」认领，认不到 400 `ATTACHMENT_NOT_CLAIMABLE` 整体回滚——**新增建项目入口的附件必须走这条认领，不要再收 `objectKey`**。②落盘路径只出自 `common/attachment-key.util.ts` 的 `resolveLocalAttachmentPath`（键须是 `project-management/`、`tender-doc-versions/`、`uploads/` 三前缀之一且形态合规，违规 400 `INVALID_OBJECT_KEY`）——**凡由 `Attachment.objectKey` 得到本地路径的代码一律调它，不许再写 `resolve(process.cwd(),'uploads',…)`**（`project-management.service.spec.ts` 有读源码的用例守着项目管理服务；**存量例外三处**还没改、另票处理：`local-ai/tender-text.service.ts` 里去掉前缀拼上传目录的那两行；归档模块 `archive-export.service.ts`、`archive-check.service.ts` 里拿键的文件名拼固定目录的各一处——后两处取不出目录之外的东西，但不走解析函数、不回退对象存储，按代码读不到另两个前缀下的附件）；对象存储写副本、删副本只对前两个前缀生效；删附件一律走 `removeAttachmentFiles`（白名单外的键不碰文件、行照删）。③归档目录名、归档文件名、归档包条目名过 `project-management/archive-name.util.ts` 清洗（限长 120；目录名清洗后为空回退项目编号）；归档取件按归档钩子定位目录（`locateArchiveProjectDir`），读侧兼容按原标题命名的存量目录。④`attachment-file` 按内容识别类型，只对 PDF 与图片 inline，其余 `attachment` 加 `application/octet-stream`；`archive-file` 的类型按扩展名白名单给（PDF、Office、txt、jpg/png，其余 `application/octet-stream`）、恒 inline；两处都恒带 `X-Content-Type-Options: nosniff`。⑤暂存行满 7 天由 `StagedAttachmentCleanupService`（每日 03:40 北京时间）先删行后删文件。上线前核对：附件键不在三前缀内的行数须为 0（语句见实施计划文末）。

> **审查源文件（2026-11-25 审计第 3 处）**：`POST /tender-review/review/upload` 把文件登记为 `FileAsset`（`category=tender_review_source`，属主=登录人，键 `review/<yyyy-MM-dd>/<32 位随机>.<扩展名>`）并只返回 `fileId`；`review/execute` 只收 `fileId`（不带即纯文本审查），不再接受对象键——记录不存在、类目或键命名空间（`assertReviewObjectKey`）不对统一 400 `REVIEW_FILE_INVALID`，他人上传 403 `REVIEW_FILE_FORBIDDEN`（admin 例外）。审查模块每次读写存储前过命名空间守卫；`StorageService` 四个方法（upload/download/delete/getPresignedUrl）对键设底线 `INVALID_OBJECT_KEY`（绝对路径、越界段、控制字符、反斜杠——**只管结构不管字符集**，存量「时间戳_中文文件名」键照常可用）；新类目在通用下载里只对上传者本人与 admin 开放——**别把它加进内部角色的兜底放行**（类目判断先于供应商/专家引用链；判断用 `isReviewSourceCategory`，含待清状态）。**删除审查任务连带清理源文件（2026-11-26）**：一份上传可被多个任务共用——任务行删后按 `objectKey` 数引用，没人用才清，**分两步**（`tender-review/review-source-cleanup.ts`）：锁住文件记录行、数引用、把记录标成待清（类目 `tender_review_source_purging`）→ 删 `.original` 与主对象 → 删记录；**不拿着数据库事务去碰对象存储**，任何一步出错记录留在待清状态（对象存储报「对象不存在」当作已删）。**建任务与清理锁同一行**（`lockReviewSourceRow`=`SELECT … FOR UPDATE`，执行审查建任务在锁内复核类目——待清的文件不会再被任务引用；**新增「建任务」入口必须走同一把锁**）。**只清登记过的审查源文件**（键名下须有该类目记录且键在 `review/` 命名空间内——存量任务的键是修复前任意内部角色可写的，不能据它删对象）。**每日 03:50 清理**（`scheduler/review-source-cleanup.service.ts`）：满 24 小时、没有任何任务在用的上传自动清；待清记录不看上传时间、次日接着清。**取候选先筛后限量**（被任务留住的记录只增不减——任务列表只回最近 50 条；先取最老一批再筛，没人用的永远轮不到）。**通用口两处旁路已封**：`tender_review_source*` 不在通用上传白名单（400 `INVALID_CATEGORY`，只能经 `POST /tender-review/review/upload` 登记）；`DELETE /api/upload/:key` 对审查源文件 409 `FILE_PROTECTED`。**删除在跑的任务=先终止审查再删行**（`activeReviews.get(id)?.abort()`；审查失败时的回写走 `markReviewInterrupted`——被终止的不写、任务行已删 P2025 到此为止），任务栏删除先过确认框。清理任何一步出错都不影响「任务已删除」。存量任务不迁移：**上线前在生产库跑 `ReviewTask` 键核对 SQL**（语句在 `docs/superpowers/plans/2026-11-25-audit-batch1-03-tender-review-upload-id.md`「执行记录」，五条都应为 0——第五条查类目是审查源文件、键却不在命名空间的文件记录）；前后端须同批部署、先 API 后工作台（旧缓存前端继续发 `objectKey` 会被静默忽略，任务退化为纯文本审查）。

### Frontend Conventions

- 门户无共享组件包（见 Shared Packages 表末注）——workbench 组件、`cn`、小工具在各门户 `src/components`/`src/lib` 本地维护；跨门户通用小工具（如剪贴板）按门户自包含各放一份，勿抽进 `@water-erp/shared`。
- 剪贴板复制一律用各门户 `src/lib/copy-to-clipboard.ts`（web/bid-portal/supplier-portal-next）：`navigator.clipboard` 仅 https/localhost 可用，http 演示环境直用=点击无反应或谎报「已复制」；util 带 `execCommand` 降级返回布尔，调用方必须按真实结果反馈。
- All portals (incl. supplier) use Next.js 16 + React 19 + Tailwind CSS v4.
- **Design system** (see `.impeccable.md`): industrial precision aesthetic — 1px hairline dividers, monospace numerals, layered navy→ice blue palette, Lucide 1.5px-stroke icons, `rounded-2xl` cards, `rounded-xl` buttons. The signature component treatment is a **neumorphic raised-border system** (directional light/dark shadow pairs derived from the page BG `oklch(0.975 0.012 258)`; never flat omnidirectional `box-shadow`) — buttons raise on hover, inset on active. Anti-patterns: no gradient buttons, no emoji-as-icons, no Material-style elevation shadows, no generic admin-template look. (`docs/glass-morphism-design-system.md` is an earlier, superseded direction; `.impeccable.md` is current.)
- No mock data fallbacks — show real DB data, loading, or empty states.
- **文案巡检闸**（`bash scripts/copy-lint.sh`，CI 硬闸；改闸先过 `copy-lint.selftest.sh`。**macOS 本机同样可信**——2026-12-01 前 BSD `xargs -d`/`grep -P`/awk 字面 `[^/*]` 三处不兼容让本机闸静默空跑仍打 ✓，S2 新增 7 处漏到 CI 才被抓；现改 `xargs -0`、PCRE 退到 perl、行内注释剥离改动态正则，全量扫描结果为空直接 exit 2）：词表 U1–U8（端口号、内部工单代号、研发黑话、emoji 图标、厂商与产品名…）+ 结构规则 `scripts/copy-lint-structure.py`——U9 环境细节进了中文文案、S1 整个异常对象进了提示（命中即红）；S2 异常的 `.message` 直接进提示、S3 解释只写在 `title` 里、A1 后端异常文案里的产品名/环境变量名/开发命令/研发黑话（存量记在 `scripts/copy-lint-baseline.txt`，**只减不增**）。写提示别直接 `toast(e?.message || '失败')`——网络层原始报错会原样到用户眼前，只认接口给的中文说明（`e instanceof ApiError ? e.message : '加载失败'`）。确属误报在**同一代码行**写 `// copy-lint-allow: 理由`；存量代码改掉后跑 `bash scripts/copy-lint.sh --prune-baseline`。
- **手写类上的工具类不生效（2026-12-04）**：各门户 `globals.css` 里手写的类（`.neu-btn-xs`、`.neu-icon-well`、`.neu-input`、`.neu-card-static`…）没有分层，Tailwind v4 的工具类在 `@layer utilities` 里——没分层的恒压过分层的，与类名先后无关。**手写类在基础状态里给某属性写过值，类名里想改同一属性的工具类一律不起作用**（`neu-btn-xs text-[var(--danger)]` 仍是灰色；`.sidebar-card` 上的 `hidden` 不隐藏）。看得出来的是颜色：**按钮颜色一律写变体类**（`is-danger`/`is-info`/`is-success`/`is-warning`；`.neu-btn-soft` 没有 `is-info`），没有变体的在工具类前加 `!`（`!text-[…]`/`!bg-[…]`——important 压得过没分层的普通声明）。闸 `node scripts/check-hand-class-color.mjs --ci`（CI validate job，先跑 `check-hand-class-color.selftest.mjs`）**只管文字颜色与背景颜色**，基线 `scripts/hand-class-color-baseline.txt` **只减不增**（一行一种写法，` ×N` 是登记的处数——同一种写法在别的行再写仍算新增；修掉存量跑 `--prune-baseline`，要登记新的存量得逐条看过后 `--write-baseline --force`，带 `--ci` 不改基线；改闸先过自测），确属误报在那一行或上一行写 `// hand-color-allow: 理由`。算「类自带」的只有没分层、不在条件查询里、单个类的基础规则（可以直接写 `color`，也可以 `@apply` 颜色工具类；外面可包 `:where(…)`、可带 `:not(.别的类)`）；原生嵌套（`.a { .b {…} }`）里的规则要两个类都在场，不算。字号、间距、置灰透明度那些不拦（差别看不出来，多是冗余；全库这类写法 800 多处，没动）。**别给「隐藏不生效」的类名补 `!`**——开评标端的侧栏、招标文件编写页的章节导航写的是窄屏隐藏，真隐藏了窄屏就没有导航（前者没有替代导航条，后者只有这一个入口）。

### Prisma Migration Notes

In non-interactive environments, use `prisma migrate dev --create-only` → `prisma db execute` → `prisma migrate resolve --applied`, or set `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION=1`.

**拉取后先 `pnpm install` 再 `migrate status`（铁律；schema drift 2026-10-16 六度应验、缺包 2026-11-10 pdfmake 实录）**：任何 pull/merge 之后、`pnpm dev` 之前，先在仓库根 `pnpm install` 同步 lockfile（远端新增 npm 依赖本地未装时，ai-worker 不带 watch、`nest build` 即 TS2307 红、比 :4001 更先暴露），再在 `apps/api` 下跑 `npx prisma migrate status` 判定——有 pending 即 `npx prisma migrate deploy && npx prisma generate`。**判定勿走「本次 diff 是否动 schema.prisma」**：存量 drift 会被脱离树代打的旧 :4001 进程掩盖（2026-10-16 实录：`83a1e057` 的 SupplierCompanyLink 早已在本地 main 但从未 deploy/generate；`dev:kill` 清掉旧进程后新 `pnpm dev` 首次编译新代码即红——症状=门户全活、唯 :4001 死。client 旧→TS 编译红，DB 旧→起来后 P2022，可叠加）。修完须整体 `pnpm dev:kill && pnpm dev`（watch 对 node_modules/.d.ts 变更不可靠），验证=10 端口全监听 + `/api/docs` 200。

## 运维环境变量（2026-07 production hardening）
- **DATABASE_URL**：现在走 pgbouncer `localhost:6432`（`?pgbouncer=true&connection_limit=10`）。直连用 `DIRECT_URL=localhost:5432`。
- **pgbouncer**：`docker-compose.yml` 新增服务 `water-erp-pgbouncer`（本地构建于 `docker/pgbouncer/`），transaction 池，scram-sha-256 认证，6432→容器6432。postgres `max_connections=200`。
- **prisma studio** 不读 `directUrl`，需 `DATABASE_URL="$DIRECT_URL" pnpm db:studio`。
- **OperationLog**：20260723000000 起为按月 RANGE 分区表，PK=`(id, createdAt)`。@Cron 04:00 预建未来 `OPERATION_LOG_PARTITION_MONTHS_AHEAD`（默认 2）个月分区 + DROP 整月过期分区（O(1)），保留期默认 180 天。**禁止 migrate diff 重生成该表 DDL**（diff 会试图改回单列 PK）。
- **pnpm db:backup / db:restore**：`scripts/db-backup.sh`（docker exec pg_dump → gzip），`BACKUP_KEEP_DAYS` 默认 14，输出 `backups/`（gitignored）。host cron 见 `docs/db-backup.md`。
- **LLM 收口**：全部 DeepSeek 调用统一走 `local-ai/LlmService`（chat/chatJson/chatMessages）。`LLM_MAX_CONCURRENCY`（默认 10，进程内信号量）、`LLM_MAX_RETRIES`（默认 2，429/5xx/网络/超时指数退避，遵守 Retry-After≤8s）；**连接建立阶段失败**（ECONNREFUSED/ETIMEDOUT 等请求未发出类）另走 `LLM_CONNECT_RETRIES`（默认 4，退避 500/1000/2000/4000ms≈8-10s，零 token 成本不占模型级预算；显式 `retries:0` 才一并关闭——2026-11-20 生产 B 机对 EdgeOne 两节点间歇拒连实录）。`tender-review/services/llm.service.ts` 已删除（死代码）。
- **OCR 多副本**：`services/ocr/start.sh` 支持 `OCR_PORT`/`OCR_HOST` 参数化。副本间 `OCR_HYBRID_PORT` 段不可重叠。API 侧 `OCR_SERVICE_URL` 支持逗号列表 round-robin（`ocr.service.ts`）。
- **ai-bid worker 扩容**：`AI_BID_WORKER_CONCURRENCY`（默认 2）；水平扩容=多开 worker 进程，BullMQ 天然安全（job ID 去重）。见 `docs/ops-scaling.md`。
- **操作日志排除默认值**：`operation-log.filter.ts` 新增 8 个高频轮询端点（通知角标/驾驶舱统计/审查任务轮询等，带方法限定 GET-only；2026-08-28 增 :3007 任务板 GET /bid/projects/dashboard 30s 轮询；2026-09-16 增 GET /operation-log——:3005 操作日志查询页（`/admin/operation-log`，admin only）自查询浏览不入日志防审计噪音，前缀连带 /my /archive /archive/verify，均只读）。**2026-12-02 日志降噪**再补 20 条（匿名公开读／会话与布局自检／定时轮询三类，全限 GET——含 `GET /api/auth/me` 与 `GET /api/bid/projects/:id`，判据见「后端日志口径」）；拿这些路径当「普通请求」样本的测试已换样本，写新测试时别再用它们。
- **公告直建项目（N16 A 方案，2026-08-17）**：信息发布中心独立发布 BID_NOTICE 且无既有项目时，联动创建 BidProject 的同时自动补建最小 PMI（前置阶段补记 COMPLETED、currentStage=BID_EVALUATION）并回填关联——:3005 开标确认面板对公告直建项目可用。
- **公告删除规则**：关联项目进入 SUBMIT 及以后（SUBMIT/OPENING/EVALUATING）→ 409 `BID_IN_PROGRESS`，须先流标/归档（P0-4，办法第49条不得损毁）；DOWNLOAD/ABORTED/ARCHIVED 可删且仅解关联（不级联）；SUBMIT+ 409 禁令不变。（2026-08-21 落地，终审裁定）**回收站闸已分叉（2026-11-23 用户裁定，推翻 2026-11-19 裁定1 同口径）**：隐藏/下架仅「已点开标确认（stage OPENING/EVALUATING）或 bidProject.openTime 已到」才 409——BidProject.stage=SUBMIT 只是投标侧标记（公告发布即 SUBMIT），PMI 可能尚在专家抽取等前置步骤，截标前允许隐藏纠错；删除闸仍用 SUBMIT 全集。
- **公告公司隔离 + 公示期满提示页（2026-10-20 用户裁定，推翻 2026-08-20「全量展示所有公司公告」契约）**：:3004 公告中心（`announcement.service.ts supplierList`）与项目机会（`supplier-portal.service.ts listBidProjects` 公开分支收口+受邀分支）只对归属公司（APPROVED `SupplierCompanyLink`）供应商开放——「全部可见」公告也不跨公司；平台级公告（companyId null）全员可见；RESTRICTED 定向白名单命中豁免公司闸（显式点名>归属）。:3002 公开门户仍全量（匿名无从判归属）。公示期满/手动下线详情不再 400 `OFFLINED`——`getPublic` 返回 200 标题壳（`titleOnly`+`offlinedReason: PUBLICITY_ENDED|OFFLINED`，附件/招标文件剥除、不计浏览），:3002/:3004 列表壳行可点进提示页（「公示期已过，不再显示公示内容」/「该公告已下线」）；项目机会侧不受公示期满影响（`resolveOwnAnnouncement` 只硬过滤 status，同日早前裁定）。邀请写闸：`inviteSuppliers`/谈判配置 `supplierIds` 禁止跨公司（400 `CROSS_COMPANY_INVITE` 列名）；AI 邀请函群发未设闸（:3005 选择器已公司隔离+读端闸门兜底）。边界闭环（同日）：供应商端 `getBidProject`/`getBidProjectOverview`（缓存路径前置过闸）/`getBidProjectDocument` 读闸 `assertProjectVisibleToSupplier`（归属∪受邀∪本人投递，403 `COMPANY_SCOPE_FORBIDDEN`）；招标文件 `checkEligibility` OPEN 收紧为「本公司库」（平台级 null 全员、存量受邀行放行，元信息/付费/下载三端点同口）；AI 邀请函群发按项目公司过滤 supplierIds（越界剔除+warn）。e2e 存量红同日修复（专家口令改从 ExpertLibrary.json 取、platform-push 赋码闸按自愈版语义、注册码改 JOIN_INSTEAD）——全量 e2e 20 套件 188 项恢复绿。
- **定时公告待发互斥（2026-11-24 用户裁定，生产实录：XCZY-XB-2026112302 同题采购公告发两条、31 家供应商收两遍通知）**：04 向导每次「确认发布」=新建一条公告（公示期限起已填即定时草稿），同项目同类型**同时只允许一条待发定时草稿**（互斥键=项目编号+类型，变更/补遗再带轮次，`announcement/scheduled-publish.util.ts` `scheduledDuplicateKey`）。①默认拒绝——409 `SCHEDULED_ANNOUNCEMENT_EXISTS`：`create` 的即时发布与定时建行、`update` 的发布转换/**新进入**待发（原本不是待发草稿）/互斥关系变了（改挂项目、类型、轮次）；已是待发的草稿做不改变互斥关系的保存（改标题、取消定时、调整时间）不触发。拦截看全部同键待发，但**只有登录人公司范围内的草稿能被替换、在提示中具名**，范围外的只报条数。仅发布向导经办人在查重弹窗确认后携 `supersedePendingScheduledIds` 放行，须覆盖全部本公司待发草稿（否则整体 409）——旧草稿同事务入回收站（HIDDEN+`metadata.recycle.supersededBy`）并拆定时；事务内重查同键、带状态条件的更新（同一请求重复提交不会建第二行）。②`checkDuplicate` 把本公司待发草稿单列 `pending`（已发布查重 `matches` 口径不变）。③scheduler 兜底**不替经办人选择**：同键多条待发（含未到点，提前发现）一条都不发，全部写 `metadata.scheduledPublishError.code=SCHEDULED_DUPLICATE_PENDING` 并通知经办人，原因把处理办法放在最前；经办人隐藏其余后保留的那条下一分钟自动发出（:3005 列表「定时待处理」橙标、详情只读视图警示条）。整分钟开头的草稿清单只是快照：发布前逐条复核最新状态，留痕取最新元数据并带状态条件写入——绝不拿快照去发或去覆盖。④定时草稿建行、新设定时或改写引用文件时即预检盖章版（`assertOfficialTenderReference`，不一致当场 400，不留到到点）。⑤scheduler 同一失败原因只打一次 ERROR（此前滞留件每分钟刷屏）。⑥配套闸：回收站中的公告不可转发布（409 `ANNOUNCEMENT_IN_RECYCLE`——定时任务/批量发布不得把刚隐藏或刚被替换的草稿发出去）；带冲突标记的草稿从回收站恢复时拆定时（否则恢复后到点又发一条）；编辑页保存沿用 `changeRound` 与 `scheduledPublishError`（系统所有的键不在表单里，载荷没带就沿用）。⑦替换他人创建的待发草稿时通知原作者（通知类型 `SCHEDULED_PUBLISH_SUPERSEDED`，登记在 `packages/shared/src/notification-registry.ts`，纯告知非待办——新增通知类型须在此登记，且 actionable 类型必须有消解出口，见 `notification-resolution-coverage.spec.ts`）；替换落下的隐藏历史带操作人姓名/IP/浏览器标识（控制器把 `recycleOperator(req)` 传入 `create`，与手动隐藏同口径）。
⑧发布入口项目归属校验（同日用户裁定）：此前任何内部账号都能给他公司的项目编号发布公告（信息发布中心把草稿的「项目编号」改成别家的再发布即可），发布联动会改写他公司投标项目并把公告挂到人家项目下。现 `create` 带项目编号即校验（存草稿时就拦）；`update` 在发布转换／显式带项目编号（编辑页保存恒带）／新进入待发时校验，按**操作人**判（控制器把 `req.user.sub` 传入 update），不是按草稿作者。置于一切有副作用的闸之前。放行=管理员／项目创建人（即使已调离公司）／项目归属公司就是登录人公司／项目无归属公司／编号对不上任何项目；否则 403 `COMPANY_SCOPE_FORBIDDEN`「该项目不属于本公司，不能为其发布公告」。无登录人上下文（定时任务）不校验——存量跨公司定时草稿到点仍会发。编号先按立项项目、miss 再按投标项目解析。只改标题等不带项目编号、不发布的保存不校验。
⑨建公告加项目行锁（同日用户裁定）：互斥检查与建行在同一事务内、先 `SELECT … FOR UPDATE` 锁项目行（`runInProjectRowLock`——先立项项目行、miss 再投标项目行，都对不上则无行可锁），同项目的建公告请求排队，后到的等前一个提交再查。`create` 的即时发布与定时建行（有互斥键时）、`update` 新进入待发（先锁再查再写）、经办人确认替换（`replacePendingScheduledInTx`）同在锁内；替换的留痕与告知在提交之后（`finishPendingSupersede`）。锁等待被数据库判为死锁（P2034）→ 409 `TX_CONFLICT` 提示重试。没有互斥键（无项目编号的政策/平台通知）直接建行、不开事务。**新增会形成待发草稿的写入口必须走同一把锁**，否则与现有入口并发时仍会建出两条。

## 双信封新轨·生产启用前清单（2026-08 双信封落地）

> **双信封大文件链路已分块化（2026-11，spec `docs/superpowers/specs/2026-11-05-dual-envelope-chunked-encryption-design.md`）**：浏览器 worker 流式加密/解密 + 服务端两遍流式剥外层（哈希闸语义不变、C_inner 零驻留），单件 500MB 密码学链路可用（上传闸已全量 500MB 对齐）；`ukey Sm4CbcChunked*` 为唯一分块密码原语，基准与部署注记见 spec「实现纪要」。

- **ADMIN_KEYSTORE_DIR 必须纳入备份**：管理方外层私钥文件不在 DB/MinIO 备份内；丢失=对应历史信封外层永久不可解（全量 PLATFORM 归因）。生产对应加密机/HSM。
- **监督推送（A-153）与上级平台推送（platform-push）已于 2026-12-09 整链删除**：前端两卡片/组件/API 库、后端两模块、SupervisionPushLog/PlatformPushLog 两表与 supervision_push_config 配置行（迁移 20261209160000）、SUPERVISION_* env 与备份要求一并收口；存量 FileAsset 行的访问回落通用兜底——内部四角色（admin/bid_host/leader/staff）可下载（与删除前白名单同集，暴露面未变，非「仅上传者+admin」）；FILE_PROTECTED 删除硬保护同步失去（上传者与 admin/bid_host 可删），开发库三类目 0 行、生产行数部署前盘点，.data/supervision/ 私钥目录留待手工清理。
- **供应商门户须 https（或 localhost）**：`@water-erp/ukey`/WebCrypto（crypto.subtle）要求 secure context，局域网 http 直连会挂。
- **clean-legacy-plaintext --execute 前**：先 dry-run 审阅清单；旧轨服务端密封资产的回看下载已支持 sealedPath 流式解密（streamFile，2026-08-21），执行后供应商回看/staff/专家下载不受影响。
- **BID_DUAL_ENVELOPE 与 dual-v2 投递入口已关闭**（2026-10-14 关旧轨；**2026-12-04 本地票 136m 关 dual-v2 投递并删除该环境变量**）：服务端 `submitBid` 仅接受 `dual-v3`，所有非 `dual-v3` 投递（含完整合法 `dual-v2` 信封）统一 400 `LEGACY_TRACK_CLOSED`（「原投递方式已停用——请绑定 CA U盾，使用新版双信封加密投递」），零落库零备份；读端解密与历史记录查询保留；**存量开标期补传已退役（2026-12-07，用户确认生产库没有旧方式投递行）**：`POST …/bid-submissions/:projectId/reupload-dual` 路由整个删除（全库零调用方——不留回 400 的墓碑，请求回 Nest 的 404），服务层 `reuploadDualEnvelope` 与只给它用的时点闸 `findActiveUnexpiredCert` 一并删除，dual-v2 写侧专用的 `DualEnvelopeService.verifySignature`/`assertEnvelopeIntact` 随之删除（关掉旧投递入口后补传是它们最后的调用方；该类现在只服务开标读端与新版剥外层）。新版补传（`reupload-v3`/`reupload-context`）与开标读端对旧方式存量记录的解密不动；守卫＝`supplier-portal/dual-v2-reupload-retired.spec.ts`（读 Nest 路由元数据·原型描述符·去注释后的源码绊线，带阳性对照）+ e2e 回 404。dual-v3 灰度开关 `CA_SUPPLIER_V3_ENABLED` 2026-11-05 转正后已于 **2026-12-02 删除**（本地票 136k）：全后端只有能力接口一处读它、服务端投递入口从不看——设 false 只会让提交页全员不可投，直接调接口仍可交。能力接口的 `allowedEnvelopeVersions` 是给旧门户读的兼容字段，**2026-12-04 起恒只列新版 `['dual-v3']`**（回答「平台收哪些方式」，与绑定无关——2026-12-02 之前的提交页拿它当第一道闸、不含新版就说「平台没开放」，回空会让先于门户上线的接口在旧页面上照旧误报）；**新代码勿再读它判能不能投，能不能投看 `activeBinding`**；要紧急停止投递应做在服务端投递与补传入口（2026-12-07 用户裁定：这个开关暂不做）。供应商提交页就绪判定＝已绑定 CA 证书 → 签名证书未过期 → 供应商身份 → 平台加密证书（`apps/supplier-portal-next/src/lib/submit-readiness.ts`，五种不能投各配文案；绑定判据唯一入口 `lib/ca-binding.ts`，绑定向导/证书页/补传卡/提交页共用）。**绑定不随证书过期失效**（2026-12-02，136k 第二批）：证书过期后能力接口照旧返回 `activeBinding`，所以有没有过期要另看签名证书的失效时间——`lib/ca-binding.ts` 的 `isSigningCertExpired`（失效时间不晚于现在即过期；没有失效时间、读不出来都不算，由接口把关）；页面判时间一律取 `@water-erp/shared` 的 `serverNowMs()`（存进 state、挂载时 `syncServerClock()`；`react-hooks/purity` 不许在渲染里调 `Date.now()`）。接口侧两道闸的边界不同：验签（`CaVerificationService`，投递/补传/绑定/证书登录等出口共用）在接口服务器上按服务器时钟比——早于生效时间回 `CA_CERT_NOT_YET_VALID`（提示是「过几分钟再试；仍不通过请联系平台管理员」，服务端打一条带证书生效时间与服务器当前时间的告警；**别让人核对电脑时间**，这个判断不在供应商电脑上做），晚于失效时间回 `CA_CERT_EXPIRED`；旧方式投递入口已于 2026-12-04（136m）关闭、存量开标期补传已于 2026-12-07 退役——投递/补传这一侧按 `SupplierCert.expiresAt` 判的时点闸（`CERT_EXPIRED`）已无消费方；新投递与新版补传的时点判断走 `CaVerificationService`（`CA_CERT_NOT_YET_VALID`/`CA_CERT_EXPIRED`）。**开标大厅的「开标期补传」入口同一口径**（2026-12-02 第三批，用户裁定「出一张置灰的卡并写明原因——和提交页同一句话」）：`ca-bid-reupload-card.tsx` 走同一个 `judgeSubmitReadiness`（判定前先 `syncServerClock()` 并等它落定）；「证书已过期」单独一种呈现——按钮置灰、原因常驻在操作行下方（`CaBidReuploadBlockedView`，样式 `.hall-act-alert` 在 `opening.css`）、给「前往重新绑定」，弹窗不渲染；那句话与提交页共用两半（`CERT_EXPIRED_WHY`/`CERT_EXPIRED_FIX`），只把「提交标书」换成「补传标书」，不带「可以先存草稿」（大厅页没有表单）。**平台暂时收不了时同样置灰（2026-12-03 第四批，用户提出「也出置灰卡，并把文案改好」）**：证书有效而平台没有在用的加密证书（接口 409 `ADMIN_CERT_MISSING`）、以及补传要用的信息取不到（`load-failed`）时，入口同样置灰并写明原因——哪种情形置灰由文案模块的一张表定（`reuploadBlockFor`），组件不另判；有提示就置灰，并且排在「放行其余情形」之前（反了说明条全没）。那句话两处是同一句写法（**2026-12-03 第七批，用户裁定「提交页那句也改」**——第六批先按「大厅：……去掉第一句并优化精简」改了大厅那句，接着提交页照同样的写法改）：标题「平台暂时无法接收标书」／「平台暂时无法接收补传的标书」，正文「请联系平台管理员，恢复后即可投递。」／「请联系平台管理员，恢复后刷新页面即可补传。」——不带「不是贵司证书的问题」（标题已经在说平台的事），不说「及时」、不重复「平台」；出字只有一个函数（`platformNotReadyBody(动词, 恢复后要做的一步)`，原 `PLATFORM_NOT_READY_WHY`/`_FIX` 两个常量已删），大厅那句＝提交页那句把「投递」换成「补传」、再多「刷新页面」一步，用例按这个关系锁（不认措辞；另锁提交页那句的字面），提示条里没有去证书页的按钮。**「刷新页面」只在大厅这句说（2026-12-03 第五批，用户裁定「只加在大厅那一句上」）**：提交页是表单，刷新会丢没保存的内容。**入口什么时候重新判（2026-12-03 第七批，用户裁定「让大厅的「刷新」按钮也重新判一次」）**：进页面判一次；大厅卡片右上角的「刷新」每点一次再判一次（大厅页记次数、经 `recheck` 传给补传卡）；外壳提示条上的「刷新」把身份读取恢复（失败→成功）以后也再判（补传卡读 `useSupplierStatus().statusError`，它在判定那个效果函数的依赖里）；实时消息、重新连上触发的刷新不带动它。正用着入口的时候（弹窗开着、正在补传）不判，等结果的时候开始用入口了、结果也不放上去——不然开着的弹窗会被收走；这一次不补判，下一次点「刷新」再判。重新判的结果：可以补传→入口亮；要把原因说出来→置灰＋原因；没绑证书→上一次显示的入口、说明条收走；读不到（补传锚点或能力接口读取失败、断网、对不上服务器时间）→这一次没有结果，保留上次显示的样子。「判一次」抽成了函数 `loadReuploadEntry`（接口层四个读取可在用例里替换，按行为测），效果函数里「什么时候判、判完怎么放上去」仍读源码守着。大厅那句仍说「刷新页面」——重新打开页面、点卡片上的「刷新」都会重新判。读平台加密证书那一次**只对 409 静默**（`getAdminCert({ silentStatuses: [409] })`）——大厅只给四种情形配了说明条，整段静默会让「没绑证书，同时这一次读取又断网或出错」的人一点反馈都没有；提交页五种情形都有说明条，才用 `silent: true`。按状态码静默的前提是这个接口的 409 只有一种，以后多了别的 409 原因要改成按业务码。**取不到供应商身份时同样置灰（2026-12-03 第五批，用户裁定「取不到供应商身份时，大厅也出说明条」）**：证书有效而身份接口读取失败、或返回里没有编号（`identity-missing`）时，入口置灰，说明条与提交页同一句「供应商身份信息加载失败，请刷新重试」（只有标题——取提交页那张表里「取不到身份」一条的标题；没有去证书页的按钮；这句话的字第八批改过，见下面「重试」一段）——此前不出入口、一句话也没有。**提交页也说这一句（2026-12-03 第七批，用户裁定「提交页在身份读取失败时说的统一」）**：提交页把身份那一次读取接住交给判定（`supplierApi.getStatus().catch(...)`），读取失败与「回 200 但没有编号」两种情形都说「供应商身份信息加载失败，请刷新重试」（第八批把「获取失败」改成了「加载失败」）；能力接口那一次读取不接——读不到它等于不知道绑没绑，照旧落进页面兜底分支、说「无法获取投递所需的信息，请刷新重试」。现在只有没绑证书照旧不出入口；身份与平台加密证书读不到不作废整段（过期排在前面），补传锚点读不到则整段作废。入口只在「开标中 + dual-v3 投递 + 解密异常」时挂载。**「刷新」与「重新加载」叫法统一（2026-12-03 第七批，用户裁定）**：供应商门户里「把数据重新读一遍」的按钮都叫「刷新」——原 16 个写「重新加载」的（含外壳提示条上那个，分布在 14 个文件）全部改名，按钮做什么不变；开标大厅卡片右上角原本就叫「刷新」。`lib/__tests__/refresh-button-wording.test.ts` 守着：源码里（块注释与整行注释不算）不再有「重新加载」，改过名的按钮按文件数下限核对文字。新增同类按钮照此叫「刷新」；提示里指路也用这个名字。**「重试」里重新读数据的也改叫「刷新」（2026-12-03 第八批，用户同意建议）**：第七批只数了「重新加载」和「刷新」两种叫法，漏了 8 个「重试」按钮。6 个是把数据重新读一遍的——异议、资格预审、合同、框架协议四个页面读取失败后的那一个，开标大厅首屏读取失败、会话加载失败的两个——全部改成「刷新」，按钮做什么不变（后一张卡的标题 2026-12-04 起改叫「大厅交流暂不可用」，见本条末尾「2026-12-04 收尾」）；**留着「重试」的是重试一个动作的两个**（证书登录、绑定向导启动失败后），「重连」（连接断开后）与「模块重新加载」（离开守卫的热更新说明）也不在其内。同一条用例（`refresh-button-wording.test.ts`）守着：不再有「重新加载」；改过名的 22 个按钮按文件数下限核对文字；「重试」只许出现在那两个文件、各一处——分三路找：单独成词的（前后不是汉字）、`<button>`/`<SpButton>` 里面的文字（「重试一下」「点击重试」这种连着写的也算，写在花括号里的字面 `{cond ? '重试一下' : '刷新'}` 也算）、按钮的名字（aria-label）与悬浮提示（title，只看按钮上的），提示句里的「请稍后重试」不算；源码文件 `.ts/.tsx/.js/.jsx/.mjs` 都扫。**以后再加「重试」按钮，先分清它重试的是动作还是读数据**：读数据的叫「刷新」，是动作才登记到那两个文件里（登记写文件与处数）。属性段读不懂时这条用例直接报错并指出文件与行（属性里的正则字面量带了 `}`、到文件结尾都没找到标签的结尾）——不是误报，把那一处属性换个写法，别去改用例。这条用例读源码前先去注释，**块注释的开头前面紧挨着字母、数字或 `*` 的不当成注释**（`image/*`、`/api/*` 是写在注释或字符串里的通配；当成注释会一直吃到下一个块注释结尾，把中间的代码一起抹掉——2026-12-03 第二轮评审指出，企业资料页当时就中着，只是抹掉的那几行里没有按钮）；**门户里读源码的用例去注释只有一份**（2026-12-03 第九批，用户同意「顺手统一」；这一段说的是供应商门户的那一份，其余五个门户 2026-12-04 起同款各一份，见下面「2026-12-04 收尾」④）：`lib/__tests__/helpers/strip-comments.ts`（`stripComments`——整行的 `//` 注释最先去、JSX 注释连花括号一起去、块注释带上面那个条件；默认保留注释原占的行、行数不变，`keepLines: false` 把注释占的行一并去掉，给按代码片段数、不报行号的用例用），10 个用例文件都引用它；`strip-comments.test.ts` 用样本守着它，另有一条绊线——别的用例文件里不再自己写一份（正则字面、直接传给 `RegExp` 的字符串，块注释的开头和结尾都认得的只能出现在这一份里；经变量、拼接、别名绕一道的不看得见）。新写读源码的用例一律用它；断言用的样本代码里别写孤零零的「斜杠星号」（它不认字符串和正则字面量）。这些错误画面上的「网络或服务异常，请稍后重试」没动（它说的是时机，与按钮的「刷新」不打架）。**同一批把身份那一句改成「加载失败」**：读不到身份时外壳提示条说「供应商身份信息加载失败，部分入口暂时隐藏。」，说明条却说「获取失败」——同一屏、同一个故障两个词；门户里读数据失败一律说「加载失败」。只改身份这一句（两处仍取同一个标题，用例另守着「说明条以外壳那半句开头」）；「无法获取投递所需的信息」「无法获取补传所需的信息」同屏没有对不上的提示条，没动。**别的门户里同样叫「刷新」（2026-12-03 用户裁定，本地票 136n）**：信息门户、采购管理工作台、专家门户、开评标管理端、移动驾驶舱里把数据重新读一遍的按钮统一叫「刷新」——43 个按钮（原来写「重试」或「重新加载」；整页出错后重新载入的那两个、身份验证失败后重新读登录状态的两个也算，后两个连「重试中…」一起改成「刷新中…」）、2 个悬浮提示、2 句说明里指路的名字跟着改，按钮做什么不变。**以后加按钮照这个判法**：点了是把数据再读一遍（重新请求接口、重新载入整页、让出错的那一段页面重新渲染）的叫「刷新」；点了是把一个动作再做一遍（重连、重新上传、重新入队、重新发送、让大模型再生成一次）的叫「重试」，并在那份用例里登记那一行；提示句里的「请稍后重试」不动。五个门户各有一条同款用例 `refresh-button-wording.test.ts`（信息门户、工作台在 `src/lib/`，其余三个在 `src/lib/__tests__/`；正文逐字相同）：不再有「重新加载」；改过名的按钮文字还是「刷新」（按文件数只数下限，写在花括号里的字面、前面带一句说明的也数得到）；「重试」只剩登记在册的——**登记按行、不按文件数**（文件、那一行、处数、为什么留着；那一行改了、删了、多了一处、用不上了都会红）。与供应商门户那两条用例的差别：那边登记按文件数、还认 `<SpButton>`；去注释那边，供应商门户 12-03 抽成了共用的 `helpers/strip-comments.ts`，这五份当时各带一份内嵌的（输出逐字相同）——2026-12-04 起也各改为引用本门户的那一份（见下面「2026-12-04 收尾」④）。**2026-12-04 收尾（用户逐项答复「1同意 2不改 3不要改 4直接改不立票 5立票处理 6 你帮我最佳处理」）**：①整页出错后重新载入的那两个按钮维持「刷新」；②专家门户身份验证失败卡片上的提示句「身份验证失败，请检查网络后重试」不改；③鸿蒙壳应用离线层的「重试」不改（ArkTS 工程，本机编译不了）；④走查碰到的三处存量问题已直接修掉、不立票，各配了读源码的用例守着——信息门户首页公告区读取失败时按出错显示（空态那一支要求「没有出错」；此前落到空态、显成「暂无公告」，出错那一支走不到；`home-announce-block.test.ts`。只有全部类型都失败才算出错，部分类型失败仍显空态是既有设计、没动）、移动驾驶舱首页横幅上的「刷新」与下拉刷新共用 `retryAll`（重取信号加一 + 主数据重读；主数据读取的依赖仍不含重取信号，含了下拉刷新时同一次会取两遍；`dashboard-retry.test.ts`）、工作台合规规则页阶段列表没取到时「刷新」先把阶段列表取回来（取阶段列表抽成 `fetchStages`，进页面那一次写成异步自调函数——效果里直接调它会多一条 `react-hooks/set-state-in-effect` 警告；取不到时显示的那一句经 `userFacingMessage` 取；`compliance-rules-retry.test.ts`。这三个门户读源码的新用例当时各内嵌一段去注释；**2026-12-04 用户裁定「每个门户收成一份 helpers/strip-comments.ts」，已做**：六个门户（信息门户、工作台、专家门户、开评标管理端、移动驾驶舱、供应商门户）现在各有一份 `src/lib/__tests__/helpers/strip-comments.ts`（函数体逐字相同；按门户自包含、不进共享包——**六个门户的 `strip-comments.test.ts` 末尾跨门户一致用例长期守着六份 `helpers/strip-comments.ts` 代码体与跨门户段用例本身逐字相同**，不一致按内容分组并带逐行差异，起点标记 `CROSS_PORTAL_HEAD` 须恰好在行首出现一次；新增门户副本须在 `PORTALS_WITH_HELPER` 与 `TEST_FILES` 登记）与一份 `strip-comments.test.ts`（样本用例与绊线各门户自带；信息门户、工作台放在 `src/lib/`——跟各门户自己的用例放，专家门户、开评标管理端、移动驾驶舱、供应商门户在 `src/lib/__tests__/`）。引入那一行四种写法都是必要的：走 Node 原生 `--test` 的四个门户带 `.ts` 扩展，其中信息门户、开评标管理端、移动驾驶舱的 tsconfig 没开 `allowImportingTsExtensions`、上面压一行 `// @ts-expect-error`，专家门户开了、不压（压了类型检查报「用不上的编译指令」）；工作台与供应商门户走 tsx、不带扩展名。新写读源码的用例一律引用本门户那一份；CI 对每个门户跑 `test`，绊线在各自的新用例里。接口侧读源码的 jest 测试同样收成一份 `apps/api/test/helpers/strip-comments.ts`（基于 TypeScript 解析器与词法扫描器，默认保留 `\n`/`\r`/`\u2028`/`\u2029` 四种行终止符，支持剥行尾 `//` 同时保住字符串与正则字面量），由 `apps/api/src/common/strip-comments.spec.ts` 守样本与单份绊线（新写读源码的接口测试须经 `<相对路径>/test/helpers/strip-comments` 引入，勿再自写去注释；绊线认不出经变量/拼接/模板串绕过、`[/][*]` 拆写或改名手写扫描器四类）。证据与已知边界见 `water-erp/docs/bugs/2026-12-01-复激活/evidence/136n/README.md` 第十三、十四节）；⑤红牌闸的 4 处内联阴影在同事的 `re-extract-modal.tsx` 里（开标确认面板「补抽专家」弹窗）——先立票 `136o`，2026-12-04 用户答复「3处理红牌闸」后已改：两组样式原样收进 `apps/web/src/app/globals.css` 的 `.bc-reextract-carved`（内凹）与 `.bc-reextract-candidate`（凸起），数值与原内联值逐字一致，红牌闸回到 0 处；守卫用例 `apps/web/src/lib/re-extract-shadow-classes.test.ts` 两头都守（样式表顶层恰有一条规则的选择器里有这个类、自己的声明带 oklch 底色与阴影；弹窗的 className 还在用且不写内联阴影——**「顶层」按花括号深度找、不看缩进**（这份样式表里 `@media` 块内有不缩进的写法）；数值不锁，拼接出来的类名、加父级前缀或 `:hover` 的选择器不算）。渲染等价在浏览器里核过：构建会把 `oklch()` 转写成 `lab()`（计算样式全同、同一位置的像素差不超过 1/255）——**比像素必须同一个元素放在页面同一位置**，不同位置底下透出的背景不同、差的是背景不是样式。闸脚本 `check-cgzxui-redcards.sh` 自己的三处毛病（`--files`/`--app` 模式下范围内没有 css 文件时 `awk` 读标准输入、脚本卡住，`--ci` 不受影响；H4 认不出带引号的键与方括号里的计算键；范围里没有 tsx 文件时报告模式 B4 的 `grep -r` 没有文件参数、转去扫当前目录）——**2026-12-09 已修（票 `136p`）**：脚本里加了 `awk_css`、`grep_tsx` 两个函数，对应的文件列表为空就不调用（**新增拿这两个列表当文件参数的 `awk`/`grep` 调用一律经它们**），H4 的正则认全内联阴影的键写法（带引号的键、方括号里的计算键、赋值；自定义属性、类型里的可选属性、数组元素、属性读取不认）；**改这个闸脚本先过 `water-erp/docs/bugs/2026-12-01-复激活/evidence/136p/` 下的四套检查**（验收脚本 `立票-复现.py`、补充回归 `修复-回归.py`、变异自查 `修复-变异.py`，修前修后对比 `修复-差异.py` 要给修之前的脚本；说明见同目录 README）。**同日稍后票 `136r` 修掉收尾时留下的三处老毛病，136p 那三份检查里受影响的地方跟着改过**（来龙去脉见 `evidence/136r/README.md`；136r 另有一套验收、补充回归、变异自查，改闸脚本两套都要过）：①报告模式 B2 连首层的扁平影也列（`0 Npx Npx` 前面是行首、冒号或逗号都认，零写成 `0px` 也算，纵向偏移必须不是零——零带了单位时 `0px 0px 16px`（光晕）、`0px 0px 0px 3px`（焦点环）看着像长度，不这样写会被当成扁平影；整条声明带 `inset` 或焦点环的照旧整条不列——焦点环零带不带单位都算，看字面的 `0 0 0` 那一条没动）——全量报告的 B2 由 6 行变 29 行；②范围里只有一个组件文件时 B4 那一行也带文件名；③H4 再认厂商前缀（`WebkitBoxShadow:` 等，`webkit`、`moz`、`o` 小写也认）、方括号里的键后跟等号（`el.style["box-shadow"] = …`）、`setProperty("box-shadow", …)`，仍不认自定义属性、`removeProperty`、数组元素、字符串里的样式表文本（正则拆成 `H4_QUOTE`/`H4_LEFT`/`H4_CAMEL`/`H4_KEY`/`H4_PAT` 几个变量；驼峰键与 `setProperty` 前面不能紧挨着字母、数字、下划线、`$`——`logoBoxShadow` 这类名字不算，现有源码逐行结果不变）；连带：136p 补充回归 A3、E1 的 B2 期望 1 行改 2 行、对比脚本加 B2 段「修之后只许多列」的例外与第二个对照（对 136p 修复之前的脚本现在是「相同 9 组、其中 6 组只是 B2 段多列」，不是逐字相同）、变异自查里七个改 H4 的变异体换成新写法的查找串。⑥另两件：`bid-alert-readability.test.tsx` 的 `codeLines` 改成在去掉注释的代码上数（注释里写着不计注释、实现却没去注释，多一行提到 `loadBidDoc(` 的注释就误红）；供应商开标大厅读不到供应商身份的那一块改说「大厅交流暂不可用」——卡片标题、点「刷新」仍读不到时的提示「供应商身份信息加载失败，大厅交流暂不可用」、读取中「正在加载大厅交流…」（「会话」在这张卡上会被读成主持人组建的开标会话；按钮做什么不变；三句话用户 2026-12-04 认了；`hall-exchange-wording.test.ts`）。证书页顶部那排卡与绑定向导已绑定面板的文字在 `lib/ukey-status-copy.ts`（副行说该做什么，不带连接地址、修订号；证书过期标黄不标绿）；验签失败的提示统一取自 `apps/api/src/ca/verification-failure-copy.ts`（八个出口共用一张「码→话」表，别再拼失败码；「证书不一致」按场景说——投递等六个出口指账号绑定的证书、绑定指本次提交的签名证书、证书登录指登录时选定的证书）。
- **管理方密钥轮转**：`POST /api/bid/admin-cert/generate` 置旧证 inactive；历史信封按 `envelope.adminCertId` 定位旧私钥（keystore 目录每证一文件，保留至其覆盖提交全部归档）。
- **供应商证书有效期与验签口径（2026-09-17）**：`SupplierCert.notBefore/expiresAt`（null=长期——mock 存量介质/旧中间件实例证书）；mock 新证书发行即带 60 天有效期（D1v2 用户裁定）。时点闸门=绑定（`BIND_CERT_EXPIRED`）；投递/补传验签那一道（`CERT_EXPIRED`，`findActiveUnexpiredCert`）已随旧方式投递入口（2026-12-04）与存量补传（2026-12-07）退役，新投递与新版补传的时点判断走 `CaVerificationService`（`CA_CERT_NOT_YET_VALID`/`CA_CERT_EXPIRED`），**历史签名复验不因嗣后过期/撤销失效**——复验走签时快照（`receiptSignature`/`confirmSignature` 增 `certSn/certPublicKey`，存量无快照回退 `Supplier.sm2PublicKey` 旧列，旧列已 @deprecated 仅回填+回退读）。回执/开标确认验签公钥已统一 ACTIVE SupplierCert（`findActiveCertForSigning`，不再读旧列——revoke 不清旧列的抵赖窗口就此关闭）。A-13 到期提醒=Scheduler `scanSupplierCertExpiry`（每日 08:15，30/7 天两档+过期补发，`expiryNotifyStage` 0/1/2 幂等）。运行中的 :17999 mock 中间件实例须重启后才会对**新生成**证书带有效期（存量盾文件向后兼容=长期）。

## 多家中标体系（2026-12-08 用户裁定，spec docs/superpowers/specs/2026-12-08-multi-winner-design.md）

**三种情形**：①联合体=第五点第一名填联合体全称一行（不改代码）；②分标段=每标段独立项目（不改代码）；③**同标段多家并列中标=真改造**——定标事实落评标结果层。

**数据模型**：`BidEvaluationResult.winner`（定标事实=中标人集合，可多行；`recommended` 维持委员会推荐原语义）。生成默认 rank1 非废标行唯一；**并列标记** = :3007 评标结果行「标为中标/取消中标」（`PATCH /bid/projects/:id/evaluation-results/winner`，AssignedHostGuard；废标行不可标/至少保留一家/**中标公告已发布或通知书已发出 409 WINNER_LOCKED**；监督日志+审计）；重生成重置回默认。**单一读入口** `bid/bid-winner.util.ts` `winnersOf`（按名次序）/`winnerNamesText`——全库「谁是中标人」读端一律走它或 `winner` 列，勿再裸查 `rank=1&&recommended`（兼容回退须带注释，读端清零由 `multi-winner-letters.test.ts` 守）。

**读端**：deliverAwardLetter 闸=「∈winner 集合」（多家每家一份）；公示状态/阳光 SCM0005（`winnings` 数组一条推多家，任一家缺信用代码/金额整条 blocked 具名）带 winners 全集；中标公告第六点以「中标行勾选」（draft 键 `bidderNWinner`，无勾选回退第一名——存量草稿零变化）生成列举句「中标单位为甲、乙，中标金额分别为人民币A（¥A）、人民币B（¥B）（含税价）」（各家金额；折扣模式各家折扣直出）；`winCandidates` 元数据落 winners 全集；供应商门户 awarded=`mine.winner`，**中标金额**＝本人中标取本家结果行的报价（并列中标各家金额不同，不显示第一名的；本家没有结果行或报价为空都显示为空，不拿别家中标人的报价顶），未中标取定标中标人里名次最前的一家（结果行都没有标记的存量回退第一名未废标行）；**供应商画像「中标次数」按 `winner` 列数**（`recommended` 是候选人标记、生成结果时前几名都有，按它数会多算）；合同解析按集合（多家歧义 409 CONTRACT_SUPPLIER_AMBIGUOUS）；保证金/平台推送/合同来源同切换。**通知书**：:3005 制作弹窗多家出选择器逐家编制（每家一份、抬头/金额各自）；**落款（采购人）＝项目归属公司优先、没有项目用登录人公司**——预览在弹窗里取，导出与发出的文档由服务端取（请求带 `pmiProjectId`，`TenderWriteService.resolveNotificationLetterOwner`：项目查不到或没有归属公司名时回退登录人公司、不过归属闸；要用项目归属公司先过归属闸，跨公司 403），弹窗两处调用都把项目编号带给接口——预览与导出的取值顺序要一起改，别只改一边（2026-12-08 曾只改了预览那一半）；开标确认 PublicityBanner 多家逐家文件+发出；台账多行。

## 唱标金额单位铁律（2026-09-14 定案）

**dual-v2（双信封新轨）投标/唱标金额以「万元」入库（裸数字，投标表单口径）；旧轨为元/带单位自由文本。** 单位隐式化是 2026-09-14 全线事故根因（供应商大厅「153.95 元」误标、价格公式与限价差一万倍、中标通知书 ¥153.95 等四波同根修复）。

- **`BidOpeningRecord.amountUnit` 落列**（迁移 `20260914120000_bid_opening_record_amount_unit`，存量已回填）：'万元'=dual-v2 裸数字口径；null=旧轨。**全部四处写入点必须落戳**（enterOpeningRecord / bid-decrypt 解密即唱标 / supplier-portal dual-v2 解密预填 / syncMultiRoundPrices）。
- **读端唯一入口** `apps/api/src/bid/opening-amount-unit.util.ts`：`resolveOpeningAmountUnitMap`（戳优先、envelopeVersion 回退推导）取单位；`parseAmountToYuan(raw,{unitHint})` 换算；`formatAmountWithUnit` 纸面证据渲染（签名/签字包/文件包/CSV 一律自含单位）；`assertNoCrossUnitEntry` 录入闸（主持人把万元换算成元录入 → 400 `PRICE_UNIT_SUSPECT`，不给确认绕行）。**禁止新代码裸读裸算 `amount`/`decryptedPrice`。**
- **新增金额字段禁止再造隐式单位列**（单位必须显式落库或字段名/后缀自带）；前端渲染走 `formatOpeningAmount/formatBidSubmissionPrice` 的 unitHint 形参（供应商端）与 `amountUnit` 分支（主持端）。
- 测试锁定：`opening-amount-unit.util.spec.ts`（单位戳优先/闸门方向）+ 两端 spec 的 dual-v2 回显/比对用例。
- **金额链单位口径地图（2026-09-15 全链审查定稿）**——新读端先对号入座再取数，禁止凭裸数字猜单位：

  ```
  dual-v2 投标表单(万元) ──密封解密──▶ BidOpeningRecord.amount(万元，amountUnit 戳)
                                        │
        syncMultiRoundPrices(元 ÷10000 回写万元) ◀── BidQuote(元) ◀── 供应商报价轮表单(label「报价(元)」，元)
                                        │
        generateEvaluationResults：parseAmountToYuan(unitHint) 换算
                                        ▼
        BidEvaluationResult.bidPrice(元) ──▶ 中标通知书/公示/评标结果(元)
  ```

  分界：**开标记录侧=万元**（读端必须 unitHint 渲染，直出「N 万元」）；**报价轮 BidQuote、评标结果、中标通知侧=元**（¥/元直显）。跨侧桥接仅两处：`syncMultiRoundPrices`（元→万元回写）与 `generateEvaluationResults`（万元→元换算），除此之外不得出现裸换算。审查结论（2026-09-15）：bid-portal evaluation-view（元侧，裸 formatBidPrice 恰好正确）与专家 quote-history 面板（元侧）均无恙；专家门户 report-step 曾漏网（¥153.9 误显万元值，0a4514cc 修复）——教训：09-14 修复波只覆盖供应商端/主持端，**新增读端一律先查本图**。


## 评标时限与澄清闸门口径（2026-09-15 合规定案）

**`evaluationDeadline` 是启动评标时设定的内部时限（now+hours），非法定投标有效期。** 超时闸门只拦结果链：`submitScores`/`confirmReport`/`generateEvaluationResults` → 409 `EVALUATION_OVERDUE`；**澄清/回避/异议/动议等过程性写操作不拦——这是法定要求而非疏漏**（招标投标法 39 条/实施条例 52 条：澄清限范围不限时刻；电子招标投标办法 33 条：澄清必须经平台交换数据电文；实施条例 51 条：不得接受投标人主动澄清——评标澄清答复通道只允许应邀回复，勿加"供应商主动发起澄清"入口）。延期走 `POST /bid/projects/:id/extend-evaluation`（监督+审计留痕）。**勿给澄清端点加 overdue 闸门。** 详查 `water-erp/docs/合规审查-评标超时澄清写操作放行-P3-10-2026-09-15.md`。Backlog（依法必招场景再启用）：extend-evaluation 未联动「通知所有投标人延长投标有效期」（评标委暂行规定 40 条/30 号令 29 条）。


## 并行会话协作约定（2026-08-26 起生效）

两个 Claude 会话并行实施不同规范计划，**分工与避让规则如下（双方必须遵守）**：

| 会话 | 负责范围 | 计划文档 |
|------|---------|---------|
| 会话 A（GB/T 43711） | GB/T 43711 规范全部工作项 | `docs/plans/GB-T-43711规范完善任务计划-2026-08-24.md` |
| 会话 B（CTS/DA-T103） | CTS-EBS01 + DA/T 103 收窄路线图剩余项（A/B/C/D 域） | `docs/superpowers/plans/2026-08-24-system-pm-process-archive-roadmap.md` |

规则：
1. **一方工作时另一方不动工作区**（不改代码、不跑会写盘的命令）。开工前先 `git status` 确认对方无未提交改动；对方有改动则等待其提交。
2. **禁用 `git add -A` / `git add .`**——只 add 自己明确改动的文件路径，防止卷入对方半成品。
3. **共享高危文件**（`apps/api/prisma/schema.prisma`、`app.module.ts`、`bid.controller.ts`、`bid-confirm-panel.tsx`、`packages/shared`）：仅在对方工作区干净时修改；schema 改动须在己方提交内附对应迁移。
4. **每完成一个小步骤即提交**，不留大跨度未提交状态；提交信息注明所属规范（如 `feat(43711):` / `feat(compliance):`）。
5. 冲突已发生时：外科手术只摘除自己的片段（按块精确匹配），不回滚对方改动，向用户报告。
6. **改 `schema.prisma` 后提交前必须 `cd apps/api && npx prisma validate`**——校验失败时 `prisma generate` 会静默失败、client 停在旧版，连锁一批"字段不存在"假报错（2026-08-26 实录：反向关系锚点空格不匹配的 no-op 导致）。脚本插入 schema 字段后必须 grep 验证插入成功。
7. **临时索引摘块提交后必须让真实索引对齐新 HEAD**（`git reset -q -- <这些路径>`，或干脆把补丁 `git apply --cached` 到真实索引再不带路径提交）——否则真实索引里这些路径仍是提交前的旧 blob，git 把它们当成「已暂存的反向改动」，对方下一次不带路径的 `git commit` 就把旧 blob 写回树里，整段提交凭空消失（2026-12-16 实录：`a5cabf10a` 的 19 个文件被 `d570b9b8d` 整体回退、守卫用例被删，半天后才发现，重新落库 `d034d1d69`）。提交完当场核 `git diff --cached --stat` 为空、`git log -1 --stat` 的文件数对得上；同理，`reset --soft` 撤回自己的提交后别忘了重提（丁那批在暂存区躺了半天）。

会话 B 的 C3 暂存件：`docs/superpowers/plans/2026-08-26-c3-non-tender-deal-pending.md`（含设计+测试代码，恢复时按文档落地）。
## 项目管理慢接口「处理中」契约（2026-11-25）

- 项目管理下同步跑 OCR / 大模型的路由用 `@PmiPending(label)`（`project-management/pmi-pending.interceptor.ts`）：请求最多等到「到达后第 13 秒」（上限 8 秒），等不到回 `202 { pending: true, jobId }`，处理函数转后台继续；前端封装层（`apps/web/src/lib/api/pm-pending.ts`）凭单号长轮询 `GET /api/project-management/pending-jobs/:jobId` 自动重取，调用方不改。**新增同类慢接口时照此接入**，不要靠放宽 `proxy.ts` 超时档。
- 附件上传（`PmiStageUploadService`）：落盘并建附件记录即返回；正文提取按项目串行转后台，未完成时响应带 `extractedPending: true` 与 `pendingJobId`。前端在封装层统一跟踪这些任务（`apps/web/src/lib/api/pmi-extraction-tracker.ts`），详情面板显示「文字识别中…」并在完成后自动更新。
- 转后台任务的字段写入走 `ExtractedFieldWriter`：只写自任务启动以来没人改过的字段；上传提取在附件被删后不再写入。操作日志记任务结束时的最终状态（`operation-log/deferred-oplog.ts`），上传照旧在响应时记。
- 任务登记表在进程内存里（单副本假设）；api 与 web 门户镜像须同批部署。spec：`docs/superpowers/specs/2026-11-25-pmi-heavy-endpoints-pending-design.md`

## 操作日志法定留存（P1-12，2026-08-25）

- **OperationLog**：过期月分区 DROP 前先归档到 MinIO（`operation-log-archive/<yyyy_mm>.jsonl.gz`，gzip JSON-lines + SHA-256），清单表 `OperationLogArchive`（month 唯一/rowCount/objectKey/sha256/sizeBytes）；归档失败**不 DROP**（下轮重试，宁可超保留期不可损毁）。`OPERATION_LOG_ARCHIVE_ENABLED=false` 可回退旧行为（直接 DROP），但启动时 warn 不满足办法第42条≥15年留存。
- **AuditLog**：保留期参数化 `AUDIT_LOG_RETENTION_DAYS`，默认 5475（15 年）；低频业务动作表直接留 PG。
- **归档对象非 FileAsset、无删除端点**（天然不可删）；归档对象须随 MinIO 备份策略覆盖，备份保留期同步 ≥15 年。
- 验证端点：`GET /operation-log/archive`（admin 清单）、`GET /operation-log/archive/verify/:month`（admin，sha256 比对）。

## 后端日志口径（2026-11-26）

- **控制台行格式**：`<时间> <级别> <进程>[@节点] <请求上下文> [模块] <消息>`，进程本地时区；请求上下文 `[req=请求号] 姓名(账号·角色)@门户 [IP]`（WS 为 `[ws=连接号]`），只在请求或握手内出现。实现：`apps/api/src/logging/`（`AppLogger extends ConsoleLogger` + `AsyncLocalStorage` 请求上下文），两个进程入口（`main.ts`、ai-bid-analysis-worker.ts）统一接入并接管全局 `console.*`。**写日志一律用 `this.logger`**——存量裸 `console` 调用由入口接管兜底，新代码别再加。WS 各消息处理函数里的日志不带连接上下文（只有握手阶段带）；socket.io 轮询握手不经过 Express 中间件，没有请求号、不进上下文。
- **请求完成行**：每个请求结束打一行 `→ <中文动作> <方法> <路径> <状态> <耗时>ms [<错误码>] <原因>[ 参数=…]`（2xx INFO、4xx WARN、5xx ERROR 加堆栈）。打印点是操作日志拦截器与异常过滤器，靠 `__oplogRecorded` 标志互斥；排除表路由成功静默、失败打一行不带参数。`HTTP_ACCESS_LOG=off` 关闭；e2e 默认关（`test/setup-throttle.ts`）。**日志降噪（2026-12-02，用户见生产日志被匿名公告列表刷屏后定）**：默认排除表按三条判据补齐——①匿名公开读（公告公开列表/详情、`/api/time`、两条公开配置）；②会话与布局自检（`GET /api/auth/me`、`user-settings`、供应商 `profile`/`status`、专家 `contact-check`）；③按定时器轮询的只读接口（通知列表、`GET /api/bid/projects/:id`（开标确认面板 30s）、`GET /api/expert/projects/:id`（待签到时 10s）、平板 `focus-hint`（2.5s，评标全程）、配对状态、在场名单、公告参与情况、回执清单、知识库列表等）。全部限定 GET，同路径写操作与子资源读照常记录；**进页面只读一次状态的接口不排**（那是真实查看行为）。**新增按定时器轮询的接口须同步登记**，否则每开一个页面就按间隔刷行；线上可临时追加 `OPERATION_LOG_EXCLUDE`（重启生效）。
- **身份**：`AuthGuard` 验签成功即记日志身份，并写进 `userId/username/role` 三列——被冻结、被顶下线、改过密码、临时账号失效的 401 行自此带账号。三列的含义是「请求所持令牌对应的账号」，不是「已认证成功」；**读这三列的读端要结合 `statusCode` 判成败**。
- **明文开关**：`LOG_PII_MASK=true` 才对手机号、身份证、银行卡、邮箱打码，**默认明文**（用户裁定；等保或密评测评前置 true）。服从开关的出口只有三处：写库请求体、参数摘要、短信控制台行。`NotificationDeliveryLog.phoneMasked` 与返回前端的 `maskedPhone` 恒掩码。只有 `admin` 读到明文，其余角色读 `/operation-log` 时服务端重新打码；**读端重打码只盖 `body` 不盖 `query`**——改造前落库的明文回执令牌（`?t=`）/邀请码（`?code=`）在 query 列仍对非 admin 可见（既有暴露、已知边界，重打码只对新写行生效）。
- **凭证恒 `***`**：全局凭证键之外另有**按路由登记的敏感键**（`operation-log/sensitive-routes.ts`：短信验证码 `code`、评标室口令 `code`、回执令牌 `t`、邀请码 `code`）。**新增承载验证码、口令、令牌的请求字段，不论键名叫什么，都要在这份登记里加一行**——e2e 会校验登记的路由真实存在。同理，没有中文摘要的高频接口在 `logging/action-labels.ts` 纠偏表补中文名。
- **级别与表**：`LOG_LEVELS` 逗号分隔（log/warn/error/fatal/debug/verbose），生产默认 `log,warn,error,fatal`，其余六级全开；**设了却全无效（如 `errror` 笔误）回退环境默认并打 warn，不会静默关掉全部级别**（终审 I-1）。`LOG_NODE` 带节点名。`OperationLog.meta`（Json）存请求号、处理器、路由模式、中文动作、来源；该表只许手写 `ADD COLUMN` 迁移。
- **着色（2026-12-02，用户见日志整屏一个颜色后定）**：只给结构上色、正文不着色——时间、进程、请求号、门户、IP、查询串、耗时、参数摘要置灰；级别标签按级别上色（INFO 绿、WARN 黄、ERROR/FATAL 红且加粗、DEBUG 洋红、VERBOSE 青），模块名同色不加粗；身份与正文保持终端默认色。完成行按 HTTP 状态上色：箭头、状态码、错误码同色（2xx 绿、3xx 青、4xx 黄、5xx 红），方法青色，耗时超过 1000ms 标黄（与操作日志页面同口径），5xx 第二行的「原始错误」红且加粗。开关 `LOG_COLOR`：未设=输出是终端才着色（**管道默认纯文本**，测试与被采集的日志不掺转义码），`on`=管道里也着色，`off`=关；`NO_COLOR` 非空一律关（优先级最高）；**只认这两个变量，不读 `FORCE_COLOR`**——外来的强制着色变量会把转义码悄悄掺进管道日志。进程环境与 `.env` 都认（进程环境优先）；开发链 `dev:api` / `dev:ai-worker` 命令级默认 `on`（`dev-api-guard.sh` 拉起的实例输出进文件，默认 `off`；手动把这两条脚本的输出重定向进文件时记得带 `LOG_COLOR=off`）；**生产 `docker logs` 要看到颜色，在 api 与 ai-worker 两个容器设 `LOG_COLOR=on`**。灰色固定为 256 色的 245（`ESC[38;5;245m`，`#8a8a8a`）——**不用 16 色的「亮黑」（SGR 90）**：它多亮随终端调色板走，网页运维终端里黑底上看不清（2026-12-04 生产实录，用户在四档里选定 245）；要固定亮度的色调写成多段码，`paint` 按顺序拼进同一个序列；浅色底的终端里灰字会淡，要清楚就 `LOG_COLOR=off`。转义码只出自 `logging/log-color.util.ts` 的 `paint`，**只包已净化的文本**——新增要着色的段落照此，别自己拼转义码、别给正文染色（对象消息同理：着色打开时 Nest 会给对象里的字符串、数字也上色，已在 `AppLogger` 里压掉）。上下文段的门户与 IP 和身份走同一道净化（空格与 `[ ] @ ( )` 换成 `?`）：两者取自匿名请求头，着色后请求号段是灰色的「系统结构」，不设防就能塞进一个跟着变灰的假请求号。测试环境一律关闭（单测 `test/setup-unit.ts`、e2e `test/setup-throttle.ts`），按纯文本断言日志行的用例不随开发机环境变红；要验着色的用例自己显式打开。
- **项目名（2026-12-08，用户看控制台日志提出「项目名都是乱码」）**：网址里的项目主键在记完成行时翻译一次——行里在动作之后带一段 `〔项目 编号 · 名称〕`（网址原样保留；用户认可的形式，如 `→ AI 分析项目〔项目 DMGY-TP-2026103006 · 1030谈判采购003〕 POST /api/project-management/<主键>/analyze 201 7ms`），同一份写进 `OperationLog.meta.project`（`kind`/`id`/`code`/`name`；净化后存，名称至多 100 字；查不到时没有这个键；不加列、不加迁移）。解析只有一处：`operation-log/log-resource.service.ts`（`LogResourceService`——只看路径参数，形似主键的值至多取前 3 个，按 投标项目→项目管理项→旧立项表 查、命中即停；命中缓存 10 分钟、未命中 60 秒、至多 5000 条；同一个主键在途合并；每个请求 300 毫秒，超时与出错都按查不到、只每分钟告警一次）。拦截器与异常过滤器有可查的参数时**先置 `__oplogRecorded` 再异步解析，解析完才打行与落库**（响应不等它，耗时不含它）；没有可查的参数走原来的同步路径；这一行既不打也不存时不查。**admin 以外的读者读不到、也搜不到状态码不小于 400 的行的项目名**（`/operation-log` 与 `/my`——否则拿主键探一下被拒的请求，就能从自己的操作历史里读出无权访问的项目名）；`keyword` 同时匹配项目编号与名称（Json 路径过滤，不建索引）。不覆盖：查询串、`参数=` 摘要与业务代码手写的主键。:3005 操作日志页「操作」列在动作与方法之间显示项目，点编号（没有编号点名称）即按关键词筛；导出 txt 带「项目：」行。设计稿 `docs/superpowers/specs/2026-12-08-log-project-label-design.md`。

## CI 流水线（2026-08-25）

`.github/workflows/ci.yml`（push main / PR，concurrency 取消旧跑）：

- **validate job**（~2.5 min，无基础设施）：install → 写 CI .env（schema env() 必需 DATABASE_URL/DIRECT_URL）→ build shared 三包 → prisma generate/validate → api tsc/lint → 全量单测（jest testTimeout 20s——PBKDF2+sm-crypto 用例在慢速 runner 超 5s 默认值）。
- **e2e job**（~4 min，pgvector:pg16 + redis:7 services + docker MinIO）：`migrate deploy` 全新库重放（迁移链健康）→ status 干净 → build → **boot smoke**（:4099 起 → docs 200 → 杀；单测绿≠能启动）→ 装 reportlab（seed 投标 PDF 依赖）→ seed（含供应商编号序列对齐）→ 起 :4001 → dual-selfcheck → 新轨 e2e 55 项 → 快照恢复（CI 重封模式）+ 旧轨 13 项 + 恢复。
- **快照重封**（`SNAPSHOT_RESEAL_CRYPTO=1`，仅 CI）：快照内 sealedKey/bidPrice 是 dev KMS 包裹、FileAsset 引用 dev 产物——异 KMS 环境解不开。恢复时缺失 FileAsset 补桩（dummy 对象+哈希）、sealedKey 置空（走 legacy 完整性校验）、bidPrice 本地重封占位价。dev 关闭保持原值（快照是证据件）。产物仅作冒烟，非证据。
- **教训闸**（memory `unit-tests-green-does-not-mean-boots` 的落地）：boot smoke 与 tsc 闸在 CI 首日各捕获一个真实 bug（ConflictException 导入漏 / Length 同类）。
- **本地 verify 闸（2026-12-08，CI 反复红诊断落地）**：`pnpm verify`（`scripts/verify-ci-local.sh`）逐步镜像 validate job 全部步骤（shared 三包+client build → prisma generate/validate → api tsc/lint → 8 门户 tsc → cgzxui/copy-lint/hand-class-color 五闸 → api 全量单测 → shared+8 门户 node:test），**全程 `TZ=UTC` 与 CI runner 对齐**——时区敏感用例本地（Asia/Shanghai）恒绿、到 CI 才红（2026-12-08 `bid.service.spec` 期望 10:00 实收 02:00 实录）。**任务收尾、尤其【合并之后】push 之前必跑**。三类红的根因（2026-12-08 诊断，近 30 push 16 红）：①双线合并结果零验证就推——跨线构造参数/函数签名漂移、闸与 e2e 夹具错位只在合并后的树上出现；②一次破坏连续多次红——旧红未修，后续每次推送全背锅（CI 只看 main 的树）；③本地×CI 时区差。e2e 不在 verify 内（破坏性 seed，按需 `pnpm --filter api test:e2e`）。同日清理：仓库从 Desktop/ERP 搬家遗留的 `core.hooksPath` 死路径已 unset。

## 采购口径与命名裁定（2026-11-03）

- **平台为采购口径**：「招标」不得泛指平台业务——BidProject 称「投标项目/开评标」；ProcurementProject 状态 BIDDING=「采购执行中」；水叮当工具/提示词/知识库同口径（`assistant/tools/labels.ts` + `system-knowledge.ts`）。
- **阶段以采购流程为准**：PMI currentStage 九阶段+直接采购备案表为唯一 canon（`progress.service.ts STAGE_LABELS`）；BidProject 阶段只在投标类提问出现（bid 工具卡标「投标项目阶段分布」）；「采购趋势」用台账轮次月度（procurement `monthly`），不用 BidProject 计数。
- **:3011 无公司隔离、总数据**（2026-11-03 用户裁定）：移动端 chat 携 `context.portal='mobile-3011'` → 内部角色置 `ctx.totalData` 短路公司过滤（`company-filter.ts`）；:3005/:3008 不带标记维持隔离。**admin 公司选择器（:3011/:3005）为显式筛选，不属隔离**。
- **统一命名**：totalAward=「成交总额」（三端）；结果构成 PENDING=「待处理」（dashboard.service 单源）。
- **「采购项目」=PMI 非邀请招标**（2026-11-04 用户裁定「只有项目管理中的项目才是进行中的项目，除邀请招标外都是采购」）：水叮当全局概览/quick-stats 的「采购项目」计数以 ProjectManagementItem 为准（非邀请招标、不含回收站）；邀请招标单列「招标项目（邀请招标）」行；旧台账立项表 ProcurementProject（全库仅 1 行）不再充当「采购项目」数据源。**台账工具（procurement.tool）2026-11-04 翻新为轮次表 ProcurementRound 主数据源**（list/detail/stats/pending/abnormal/monthly/methods/suppliers——节资口径同 getStats 仅 AWARDED；pending=轮次待处理，页面同口径）；**新增 pmi.tool**（PMI 清单/详情，阶段 canon 标签）；方式参数跨词汇别名（method-filter.util：竞争性谈判↔谈判采购、LLM 简称容错）。
- **:3011 总数据=门户全页面**（2026-11-03 裁定，2026-11-04 扩面）：不只水叮当——`resolveScope` 第 3 参 portalSource（`common/portal-source.util` 归一化 `x-portal-source` 头，代理注入不可伪造）：mobile-3011 + leader/staff/bid_host 无显式公司筛选 → 全库视野；已穿参 dashboard(/badges)、procurements(list/stats)、progress(stats/ai-insights/upcoming)、ai/mobile-brief、alerts/overview、bid projects/dashboard；admin 选择器不受影响、外部角色不放开、:3005/:3008 维持隔离。
- **邀请招标项目例外**：其采购文件阶段徽章显法定名「招标文件」（progress-content 按方式模板），分布图仍用 canon「采购文件」——维持现状（裁定 #3）。
- **公开招标入项目管理**（2026-11-20 用户裁定，spec `docs/superpowers/specs/2026-11-20-public-bidding-method-design.md`）：PMI 第六方式（前端 `PROCUREMENT_METHODS`/后端 `METHOD_STAGE_TEMPLATES` 镜像）——邀请招标同构 8 阶段，但 04 显「招标公告公示」（法定口吻，非 canon「采购公告公示」）、03「招标文件」/05「专家抽取」同邀请招标；**供应商组织走公告公示**（公告公开型，不入 `INVITATION_SCOPED_METHODS`、不发邀请、不受 ≥3 家已接受邀请闸）。编写类型 `PUBLIC_BIDDING`（问卷/替换计划复用邀请招标引擎）；docx 模板两份克隆自邀请招标版、**招标人口吻**（采购人→招标人、进行招标·现公告如下；占位符 token 不变），生成脚本 `apps/api/scripts/make-public-bidding-templates.py`；导出 typeLabel 文件=「招标文件」、公告名称=「公开招标公告」（2026-11-24 用户裁定名称统一，与「邀请招标公告」对仗；docx **文书内部标题仍「招标公告」法定口吻**——两面对象不同勿混）。**统计分列两行**（同日裁定）：「采购项目」=PMI 非招标两方式（邀请招标∪公开招标均不计入），「招标项目（公开招标）/（邀请招标）」各自单列（global-overview/quick-stats/labels）。随工修正：公告直建 `createItemFromAnnouncement` 的公告型方式清单（原 `['竞价','直接','邀请']` 与 2026-11-12 流程互换语义相反）=谈判/询比/竞价/公开招标，直建 PMI 阶段名按方式模板覆写（公开招标直建显法定名）。
- 枚举标签唯一裸出面是**卡片 rows**（answer 有双兜底）：新增枚举值必须同步 `assistant/tools/labels.ts` 与 `STAGE_LABELS`（CLARIFY_NOTICE/DIRECT_PURCHASE_FILING 两度实录漏映射）。
- **术语基线（2026-12-11 用户裁定）**：全系统中文表述以 `water-erp/docs/术语基线-平台口径与法规用语对照表.md` 为准——写新文案先查它，改口径先改它再改代码；评标为名、评审为动；界面上获胜方叫「中标人」；投标方提交的文件按采购方式叫「标书／响应文件」（`bidDocumentLabel`，界面不出现「投标文件」），「标书」只指供应商投递的文件；枚举标签以共享包为单源（`STAGE_LABEL`、`ROLE_LABEL`、`PMI_STAGE_LABEL`、`CONTRACT_STATUS_LABEL` 等，各门户不再各留一份）。巡查台账见 `water-erp/docs/术语巡查台账-2026-12.md`。
- **法定文书模板（2026-12-14 ～ 12-16 用户裁定，基线第 8 节）**：`apps/api/模板文件/` 实为 **19 份 docx**（另 1 份 xlsx 台账与 `.bak4` 备份），口径以基线第 8 节为准。四个要点：①时间占位符 `{{开标时间}}` 填的是开标时间，而平台投标截止比开标早 10 分钟——**非招标文书的时间行写「开启时间」、直接采购写「商谈时间」**，不要标成「提交响应文件截止时间」；②两份公告模板冻结不再维护（邀请招标公告、直接采购公告，被 `INVITED_NO_PROCUREMENT_NOTICE` 拦截）；③模板固定文本是代码契约——改模板前先对 `water-erp/docs/术语巡查-2026-12/文书-代码依赖清单.md`（297 处 `targetText` + 得分点章节正则 + 删表正则），改完同步并补读真实模板的用例；**改了 docx 须重建 api 镜像**（模板随镜像打包）；④非招标文书用采购系词、招标文书用招标系词、通知书维持单模板；`extractBidOpeningTimeFromText` 新旧时间标签都认（开标时间／开启时间／商谈时间／递交截止及商谈时间），改时间行标签时同步。部署后人工步骤：接口与 ai-bid worker 都在跑时在 `apps/api` 下跑 `npx tsx scripts/seed-assistant-kb.ts --force`（重灌更新后的四篇水叮当操作指引，到 READY 才可检索）；`@water-erp/shared` 有新导出（`bidDocumentLabel`、`BID_SUBMIT_STATUS_LABEL`、`ROLE_LABEL`、`PROJECT_MANAGEMENT_STATUS_LABEL`、`CONTRACT_STATUS_LABEL`），拉取后先 build 再起门户。

## 谈判采购文件读端口径（2026-10-20 定案）

**谈判采购不发布采购公告（BID_NOTICE），采购邀请书替代公告位**——故 `BidDocument` 表对谈判项目**恒空**，采购文件经 Redis `negotiation-config:{projectId}` 交付（`refFileKeys`=PMI 阶段附件主轨·本地 uploads/ 磁盘 + MinIO 副本双轨——写入即落副本、读取本地→MinIO 回退、双失 404 ATTACHMENT_FILE_MISSING，2026-11-20，spec docs/superpowers/specs/2026-11-20-pmi-attachment-dual-track-design.md；`attachFileIds`/`refFileKeys` 兜底=FileAsset·MinIO）。任何读 `BidDocument` 的消费端对谈判项目都会拿到空——新消费端先判采购方式：

- **供应商端**（:3004 详情页）：已适配（14f55c5f，2026-10-19）——Attachment 主轨 + FileAsset 兼容轨 + 专用流式下载端点。
- **专家端**（:3006 文件获取一步的「招标/采购文件」卡）：已适配（2026-10-20，SWHI-TP-2026102003 实录）——`resolveTenderDocumentMeta` 公告轨 miss 回退谈判轨（meta 带 `source:'negotiation'` + `files[]`）；下载端点 `GET /expert/projects/:id/negotiation-files/:fileId/download`（闸=评标室口令+专家五项核验+引用集 `FILE_NOT_IN_CONFIG`；docx 统一转 PDF 预览；监督日志「访问谈判采购文件」）。**勿给专家端加供应商获取窗口闸**——窗口面向供应商获取期，评标阶段核对原文是法定需要。
- **AI 辅助评标 worker**（`plaintext-fetcher.fetchTenderPlaintext`）：已适配（2026-10-20 同日）——公告轨 miss 回退谈判轨，返回 `{buffer, fileName}` 供 processFile 按真实扩展名分派（docx=mammoth/pdf=pdftotext/扫描件=OCR）；FileAsset 兼容轨按 sealedPath/sealedKey 解封（general 类目受 UPLOAD_SERVER_SEAL 密封，裸读 key 吐密文——专家端下载端点同日加固）。
- 公开/邀请/询比/竞价走 04 公告向导「引用采购文件」→ `attachFromObject` 建 BidDocument，专家端天然可见；直接采购同理（但当前 ZJ 项目 0 专家 0 公告，无实际爆发点，若将来配专家且未发公告同样断链）。

## 国资监管数据提取·发送监管平台（2026-11-30，spec docs/superpowers/specs/2026-11-30-sasac-open-extract-api-design.md）

- :3005 采购台账「国资监管数据对接」弹窗（按钮名 2026-12-01 由「国资监管数据生成」改）工具栏「发送监管平台」= 把弹窗当前三张表（含人工补录）**发布为版本**（`POST /api/sasac/publish`，admin；快照行带 `projectCount/supplierCount/orgTreeCount` 三列行数统计——版本列表/最新读取只读列不解 JSON，`getSnapshot` 才读三张表载荷；发布人显示名按 `sub` 查库取 displayName，JWT 载荷无 name）；发布前完备性检查（空值 / 类型 / 超长逐格判定，服务端单一实现 `sasac/sasac-completeness.util.ts`；入库行经 `sanitizeRow` 白名单归一——纯空白单元格发布为 `null`、非空 trim），有未完备项须 `confirmIncomplete=true` 才可发布。
- 对方（另一套国资监管数据平台）**拉取**：`GET /api/sasac/open/v1/extract|versions|versions/:version`（`@Public()` + `SasacOpenAuthGuard`：`X-App-Key`/`X-Timestamp`/`X-Sign`=hex(HMAC-SHA256(AppSecret,"METHOD\n路径\n时间戳"))，±5 分钟，路径含 /api 前缀；限流 60/分钟；可选 `SASAC_OPEN_IP_ALLOWLIST`；凭证密文不可解按 401 `SASAC_AUTH_FAILED` 处理并落访问日志，不 500 外泄）。响应只含表格列 + version/publishedAt。
- **界面（2026-12-01 终版：一个按钮、一个弹窗、两步骤）**：提取弹窗工具栏只留「导出 Excel」「发送监管平台」；「发送监管平台」弹窗（`sasac-publish-dialog.tsx`）为**步骤流**（用户裁定「做成多个步骤，而不是两个分割开的内容」，标题栏右侧 `● 发布数据 → ○ 对接信息` 步骤指示）——步骤①「发布数据」（顶部「最近发布 时间 · 方式」，打开即检查 → 按指标汇总 → 发布 → 已发布）→ 步骤②「对接信息」（`sasac-integration-panel.tsx`，首次进入才加载、之后保持挂载）。**按钮编排（同日二次裁定「确认发布和流程格格不入，重新编排」）**：每状态单主按钮——检查中=「关闭」；确认态=「返回」+「发布/确认发布」（未完备时按钮名即确认，2026-11-30 完备性确认裁定的载体；确认态无「下一步」，发布是步骤①唯一推进）；已发布=「完成」+「下一步 · 对接信息」（主按钮，发布后的自然去向）；步骤②=「上一步 / 完成」。发布成功与重新打开经 `refreshKey` 让面板重拉版本/提取统计（不重置只显示一次的 AppSecret）——顶部「最近发布 / 最近提取 / 累计提取」（`GET /api/sasac/access-stats?profile=`：成功 200 / 被拒绝 401·403 / 未取到 404 三类计数 + 最近一次成功）。**界面不显示版本号（2026-12-01 用户裁定「进行全局统一」）**：版本随归档/每日自动发布单调递增、数字累积过大，最近发布 / 最近提取 / 发布记录 / 提取记录 / 已发布提示一律按时间标识；`version` 只作后端主键与对外接口字段。**弹窗数据范围固定全部公司（2026-12-02 用户裁定「一起改」）**：提取弹窗 / 发布窗 / 对接面板不再跟随台账页公司选择器（三组件无 `companyId` 属性），手动发布与归档/每日自动发布、「发布记录」、对方缺省拉取同口径——此前选着某家公司发布落成公司范围版本，界面「最近发布」有值而对方不带 `?companyId=` 取不到（生产实录）；`?companyId=` 只留接口层，存量公司范围版本不迁移。同日行数语义收口：`/versions` 版本清单调用不记 `rowCount`（版本数≠数据行，曾致「行数 1/2」误读）；`counts` 键按口径给表名（国资委 `projects/suppliers/orgTree`、水利厅 `shuiliProjects/shuiliProcess/shuiliSuppliers`——落列映射 基础信息→projectCount、过程信息→orgTreeCount、采购供应商→supplierCount，对外不露国资委键名，2026-12-04），提取记录「内容」列区分版本列表 / 提取数据，对接信息含「复制对接信息」（地址 + AppKey + 本次会话生成的 AppSecret）与**「阅读接口文档 / 下载接口文档」按钮**（`GET /api/sasac/interface-doc` admin：读 `docs/国资监管数据提取接口说明-V1.0.md` 原文返回 `{filename,markdown}`，阅读=嵌套 Modal react-markdown 渲染（表格按 neu-table，勿用聊天窗的表格转文本降级）、下载=Blob 按服务端文件名另存；路径可用 `SASAC_INTERFACE_DOC_PATH` 覆盖（设了即权威；未设按候选找：cwd 上溯 `../../docs/`（dev）→ `/app/docs/`，生产镜像经 `backend/Dockerfile.api` `COPY docs/国资监管数据提取接口说明-V1.0.md /app/docs/` 打入——**不重打镜像则两按钮恒 404「接口文档文件不存在」**（2026-12-04 生产实录），文档更新后同样须重建 api 镜像），提取记录只逐条列成功、被拒绝的访问合并一行可展开（`access-logs?status=success|rejected|missed&profile=`）；日志 `ip` 去 `::ffff:` 前缀入库与读取。发布窗确认态按指标汇总提示（`check` 响应 `incompleteCount/affectedRows/summary`，不逐行）。
- **补录持久化 + 自动发布（2026-12-01 用户裁定）**：提取弹窗改写的单元格按行存 `sasac_row_overrides`（`PUT /api/sasac/overrides/:table/:rowKey` 按行合并，空值=撤销），`ProcurementsService.sasacExtract` 经 `applyRowOverrides` 合并——手动/自动发布同源（改写的值不许丢）。自动发布 `SasacService.autoPublish`：PMI 归档（`completeProject` 事务后 fire-and-forget，`@Optional()` 注入）+ 每日 02:00（北京）定时兜底，全量提取→发布 ALL 范围新版本、未完备照常发布、操作人「系统」、快照落 `trigger/triggerDetail`；失败只 `error` 日志 + 通知 admin（`SASAC_AUTO_PUBLISH_FAILED`），成功不打扰。**两口径一致（2026-12-02 用户裁定「归档、每日定时也需要针对水利厅，除内容和接口不同其他保持一致」，推翻早前只发国资委）**：一次触发全量提取只跑一次，国资委→水利厅顺序各发一版（各自 skipUnchanged / 版本序列 / trigger），返回 `Record<SasacProfile, 结果|null>`；提取失败两口径合并一条通知，单口径落库失败只通知该口径、不拖累另一口径。稳健性：补录值按列类型校验（数值/日期/长度）；快照落 `contentHash`，自动发布内容无变化不建新版、空库不发、进程内串行；弹窗重新提取前先冲刷防抖窗内的补录。`GET /api/sasac/publish/versions` 供对接信息页签「发布记录」。模块依赖：SasacModule → ProcurementsModule/NotificationModule（导出 SasacService）；ProjectManagementModule → SasacModule。
- **双口径（2026-12-01 用户裁定）**：弹窗顶部切换「国资委 ｜ 水利厅」。水利厅=《水利厅_采购指标指标采集说明_2026-11-25》三张表（基础信息 15 / 过程信息 15 / 采购供应商 10，按项目编号挂接），列定义单一实现 `sasac/sasac-profiles.ts`（前端镜像 `SHUILI_TABLE_DEFS`）；行内存中文、导出/发布时转代码（M01…、阶段 1–10/-1/-2、是否 Y/N 可切）；过程信息按阶段有条件必填；27 位项目编号 `sasac_shuili_project_codes` 稳定分配；设置 `sasac_profile_settings`（集团名称/编码、是否格式）；在国资委提取结果之上重组（`sasac-shuili.extract.ts`：阶段/阶段时间/未闭环/投标供应商与金额/数据日期；采购人联系电话=联系人（创建人/需求人）账号手机号——基础提取解密 `User.phone` 带出 `contactPhone`，2026-12-04 用户裁定 B 口径，不走公司信息管理旧列〔已条目化无人维护恒空〕，解封失败留空不阻断）。报送方式未定 → 先导出 Excel（`lib/sasac-shuili-export.ts`）+ 快照 `profile=SHUILI`（`payload` 列）。接口 `GET /api/sasac/extract?profile=`、check/publish 带 profile、`/sasac/profile/settings`；**对外拉取接口两口径各自独立（2026-12-01 用户裁定「不能混用」，推翻早前 ?profile= 混用设计）**——国资委 `/api/sasac/open/v1/*`、水利厅 `/api/sasac/open/shuili/v1/*`（控制器抽象基类+两个显式构造子类，Nest DI 缺显式 constructor 即 500；guard `profileOfPath` 判口径），**凭证按口径各一套**（`(profile, appKey)` 唯一，一方钥匙打不开另一方），访问日志/统计分口径，`GET /sasac/config` 返回 `{ baseUrl, shuiliBaseUrl }`；迁移 `20261201140000_sasac_profile_split_open`。自动发布（归档/定时）两口径一致（2026-12-02 起，见上条）。
- 凭证：对接面板生成/重置（AppSecret 密文落库、明文仅生成时返回一次；生成中弹窗禁关）；每次到达控制器的提取请求落 `SasacOpenAccessLog`（限流 429 除外；保留 180 天；对外 GET 已默认排除出 OperationLog）。对外基址显示取 `SASAC_OPEN_BASE_URL`（生产 `https://ssyc.scsfjt.com/api/sasac/open/v1`，前提根域 `/api/` 反代到 API）。与阳光采购 SCM 推送互不相干（监督推送 A-153 与上级平台推送 platform-push 已于 2026-12-09 整链下线删除）。
