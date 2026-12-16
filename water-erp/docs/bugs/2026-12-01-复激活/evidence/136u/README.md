# 136u · 谈判采购文件卡对名册外供应商挂「下载采购文件」必 403 入口（＋查询复用＋文档口径）

本地派生票（136j 评审存疑 B+D、建议 4；票面见票修队列 136u 行）。修复提交：`f958008b6`（首轮）＋ `24d90e6a9`（评审二批：必改 1 列表收口＋建议 1/2）。

## 一、根因与修法

- 根因（与 136j 同构）：`getBidProject` 对看得到项目的供应商**无条件**挂谈判配置摘要（`fetchNegotiationConfigs`）→ 详情页出「谈判采购文件（共 N 个）」卡＋「下载采购文件」按钮；清单/下载端点走 `assertNegotiationAccess` 按 `projectId_supplierName` 名册行拦 → 名册外（公司归属可见）点了 403 `NOT_INVITED`「您未被邀请参与该项目」。下载口拦得对，页面多挂。
- 主修：摘要只在 `member`（136j 引入的 BidSupplier 按 supplierId 行）为真时 fetch＋挂；名册外 `negotiation = null` → 前端落 **bidDoc 公告轨**（新谈判项目有 BidDocument 照常可下）或「暂无采购文件」空态（存量无公告）——与 136j「暂无邀请书」同口径。两侧口径等价：member 按 supplierId 与下载口按 projectId_supplierName 是同一行集合（BidSupplier 唯一约束）。
  - **首轮修复时误判「列表富化不动、纯展示不涉下载口」——评审必改 1 推翻**：`bids/page.tsx` 列表行 `nego &&` 直接渲染「下载采购文件」按钮、`downloadNegotiationFiles` 同样直调名册闸下载端点。二批已同口径收口（见下）。
- 顺带①（136j 建议 4）：`getBidProject` 里名册/投递查询原先各发两次（可见性闸一次、member/意向状态一次）。改为先查一次（`preInvited`＋`preSubmitted` 带 `status`）传入 `assertProjectVisibleToSupplier` 新可选参 `precomputed`——其余 4 个调用方不传走旧路、零行为变化；member=preInvited、意向 `submitted` 由 `preSubmitted?.status === 'submitted'` 派生（与旧 `status:'submitted'` 过滤查询等价布尔；draft/withdrawn 行不再误判）。净省 2 次查询/次调用。
- 顺带②：CLAUDE.md「谈判采购文件读端口径（2026-10-20 定案）」段头补 2026-12-14 双时代口径注——11-12 互换后新谈判项目为公告公开型（BidDocument 有货走公告轨）；「不发布公告、BidDocument 恒空」判读链只适用互换前存量；消费端按「有无关联公告」分流。

## 二、测试（先红后绿）

`supplier-portal.service.spec.ts` 新增 describe「谈判采购文件摘要只挂名册内（136u）」四条：名册内照挂摘要（锚，改前即绿）、名册外即使 Redis 有配置也不挂（红→绿）、无 supplierId 不挂（红→绿）、查询复用——getBidProject 全流程 `bidSupplier.findFirst` 与 `supplierBidSubmission.findFirst` 各恰 1 次（红→绿，原先 2+2）。修前 3 红 1 绿 → 修后：本文件 241/241、supplier-portal 目录 18 套 341 条、tsc 0 错、eslint 0 错（9 条存量 warning，行号平移、不在改动行）。一处既有意向用例夹具补 `status: 'submitted'`（136u 起 submitted 由行内 status 派生，夹具带上才是真实行形状——旧断言依赖 mock 不看 where 的宽容）。

二批（`24d90e6a9`）加：列表用例（名册内照挂/名册外不挂/Redis 只查名册内项目——修前红在 `outRow.negotiation` 收到完整摘要）＋意向 draft/withdrawn 两条绊线（杀变异 M5）。修后本文件 242/242、tsc 0 错、eslint 0 错（9 条存量 warning 不在改动行）。

## 三、UI 实演（2026-12-14，开发环境 :3004，项目 SWHI-TP-2026110201·谈判采购）

场景构造：两谈判项目 Redis 均无配置（136j 评审者核过），临时写 `negotiation-config:<projectId>`（窗口盖住当前、free、2 个假 refFileKeys——只喂 fileCount 展示，**未点下载**），走完即删（写前确认键不存在、删后确认无残留）。登录前两账号核无活跃会话。

| 视角 | 结果 | 截图 |
|---|---|---|
| 名册外·同公司（重庆蜀通，co-swhi-sjy 归属可见、名册无行） | **无谈判文件卡、无下载按钮**——采购文件段落落 bidDoc 公告轨（该 400「下载时间已截止」为既有业务回绝，修前修后同在，票外）；全页无 negotiation-files 请求 | 修后-3004-蜀通-名册外-无谈判文件卡.png |
| 名册内（中科院，名册行在） | 「谈判采购文件（共 2 个）」卡照挂：获取窗口、下载按钮齐全（未点击——refFileKeys 为展示占位） | 修后-3004-中科院-名册内-谈判文件卡照挂.png |

（同页「暂无邀请书」＝136j 修复后名册外口径，佐证两票一致。走查只读＋fetch 登出。）

## 四、独立评审（首轮 2026-12-14）

结论：**必改 1、建议 2、存疑 1**。

- **必改 1（已修，提交 `24d90e6a9`）**：首轮注释/提交声称「列表富化为纯展示信息不涉下载口」与事实不符——`bids/page.tsx:316-331` 列表行按 `p.negotiation` 渲染「下载采购文件」按钮、`downloadNegotiationFiles` 直调 `getNegotiationFiles`（名册闸）→ 名册外（公开分支可见，如存量谈判项目公告化后经公告桥接腿入列）点了 403。修法：`listBidProjects` 提升名册全集 `rosterSet`（复用 ：1531 既有 `bidSupplier.findMany` 结果，零额外查询），富化改为 `rosterSet.has(i.id) ? cfg : null`、`fetchNegotiationConfigs` 只查名册内项目（名册外连 Redis 都不再白查）；修正详情侧事实错误注释。新增列表单测（名册内照挂/名册外不挂/Redis 键不出现在调用面），修前红——正落在原「无条件富化」上。
- **建议 1（已修，同提交）**：补 draft/withdrawn 两条意向绊线用例——杀变异 M5（`preSubmitted?.status === 'submitted'` 弱化成 `!!preSubmitted` 时这两条会红：草稿/已撤回被误判已投递、误禁取消）。
- **建议 2（已修，同提交）**：CLAUDE.md 注记措辞对齐权威清单——「与询比采购、竞价采购、公开招标同构（公告公开型四方式 `NOTICE_BASED_METHODS`，邀请招标互换为邀请型）」；「详情页摘要」改「详情页与项目机会列表行同口径」。
- **存疑 1（记录不改，既有问题）**：`assertNegotiationAccess` 按 `projectId_supplierName` 匹配名册、member 按 supplierId——公司更名理论上可致两口径分叉（开发库 0 错配）。后续统一改造另议。
- 列表收口未再做一轮 DB 写入式 UI 走查：前端 `nego &&` 条件渲染零改动（第三节已实演），开发库在库谈判项目 deadline 均已过、列表本就不展示（构造场景须改业务表数据）；后端闸由新单测钉死（红绿都正落在收口上）。验收时如有需要可再构造。

## 五、二批独立评审（2026-12-14，对增量 `24d90e6a9`）

结论：**必改 0 / 建议 0 / 存疑 1**。评审者独立核验：rosterSet 填充/消费位置与无 supplierId 防御分支语义（null 是修正非回归——该分支下载口本就 400，原无条件挂 cfg 同属必 403 入口）；`fetchNegotiationConfigs` 空数组早退、空列表/黑名单早退不受影响；新用例 mock 与真实查询形状吻合（合并分支忠实覆盖受邀明细 ：1548 与公开收口 ：1595 两条同形查询），Redis 键断言同时杀「去闸」「去过滤」两个变异；draft/withdrawn 断言实证可杀 `!!preSubmitted` 变异；列表=详情口径一致（全库仅 ：1737/:2352 两处挂 negotiation，均已闸）；CLAUDE.md 新措辞与 `NOTICE_BASED_METHODS`（project-management.service.ts:593）、`INVITATION_SCOPED_METHODS`（:168）实存清单核对一致。测试实跑 136u 块 5 绿、整文件 242 绿。

**存疑 1（与首轮同一条，非本批引入、不阻断）**：列表/详情闸按 `BidSupplier.supplierId`、下载闸 `assertNegotiationAccess` 按 `[projectId, supplierName]`——分歧仅在供应商改名/删除（SetNull）后出现（改名后列表可能挂按钮而下载 403）。两创建路径均同时写 id+name，开发库 0 错配。如要收口属另票（统一闸键或改名联动名册行）。
