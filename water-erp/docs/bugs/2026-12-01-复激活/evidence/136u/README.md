# 136u · 谈判采购文件卡对名册外供应商挂「下载采购文件」必 403 入口（＋查询复用＋文档口径）

本地派生票（136j 评审存疑 B+D、建议 4；票面见票修队列 136u 行）。修复提交：`f958008b6`。

## 一、根因与修法

- 根因（与 136j 同构）：`getBidProject` 对看得到项目的供应商**无条件**挂谈判配置摘要（`fetchNegotiationConfigs`）→ 详情页出「谈判采购文件（共 N 个）」卡＋「下载采购文件」按钮；清单/下载端点走 `assertNegotiationAccess` 按 `projectId_supplierName` 名册行拦 → 名册外（公司归属可见）点了 403 `NOT_INVITED`「您未被邀请参与该项目」。下载口拦得对，页面多挂。
- 主修：摘要只在 `member`（136j 引入的 BidSupplier 按 supplierId 行）为真时 fetch＋挂；名册外 `negotiation = null` → 前端落 **bidDoc 公告轨**（新谈判项目有 BidDocument 照常可下）或「暂无采购文件」空态（存量无公告）——与 136j「暂无邀请书」同口径。两侧口径等价：member 按 supplierId 与下载口按 projectId_supplierName 是同一行集合（BidSupplier 唯一约束）。**列表富化不动**——`listBidProjects` 的窗口信息是纯展示（列表行无下载按钮、不是 403 入口）。
- 顺带①（136j 建议 4）：`getBidProject` 里名册/投递查询原先各发两次（可见性闸一次、member/意向状态一次）。改为先查一次（`preInvited`＋`preSubmitted` 带 `status`）传入 `assertProjectVisibleToSupplier` 新可选参 `precomputed`——其余 4 个调用方不传走旧路、零行为变化；member=preInvited、意向 `submitted` 由 `preSubmitted?.status === 'submitted'` 派生（与旧 `status:'submitted'` 过滤查询等价布尔；draft/withdrawn 行不再误判）。净省 2 次查询/次调用。
- 顺带②：CLAUDE.md「谈判采购文件读端口径（2026-10-20 定案）」段头补 2026-12-14 双时代口径注——11-12 互换后新谈判项目为公告公开型（BidDocument 有货走公告轨）；「不发布公告、BidDocument 恒空」判读链只适用互换前存量；消费端按「有无关联公告」分流。

## 二、测试（先红后绿）

`supplier-portal.service.spec.ts` 新增 describe「谈判采购文件摘要只挂名册内（136u）」四条：名册内照挂摘要（锚，改前即绿）、名册外即使 Redis 有配置也不挂（红→绿）、无 supplierId 不挂（红→绿）、查询复用——getBidProject 全流程 `bidSupplier.findFirst` 与 `supplierBidSubmission.findFirst` 各恰 1 次（红→绿，原先 2+2）。修前 3 红 1 绿 → 修后：本文件 241/241、supplier-portal 目录 18 套 341 条、tsc 0 错、eslint 0 错（9 条存量 warning，行号平移、不在改动行）。一处既有意向用例夹具补 `status: 'submitted'`（136u 起 submitted 由行内 status 派生，夹具带上才是真实行形状——旧断言依赖 mock 不看 where 的宽容）。

## 三、UI 实演（2026-12-14，开发环境 :3004，项目 SWHI-TP-2026110201·谈判采购）

场景构造：两谈判项目 Redis 均无配置（136j 评审者核过），临时写 `negotiation-config:<projectId>`（窗口盖住当前、free、2 个假 refFileKeys——只喂 fileCount 展示，**未点下载**），走完即删（写前确认键不存在、删后确认无残留）。登录前两账号核无活跃会话。

| 视角 | 结果 | 截图 |
|---|---|---|
| 名册外·同公司（重庆蜀通，co-swhi-sjy 归属可见、名册无行） | **无谈判文件卡、无下载按钮**——采购文件段落落 bidDoc 公告轨（该 400「下载时间已截止」为既有业务回绝，修前修后同在，票外）；全页无 negotiation-files 请求 | 修后-3004-蜀通-名册外-无谈判文件卡.png |
| 名册内（中科院，名册行在） | 「谈判采购文件（共 2 个）」卡照挂：获取窗口、下载按钮齐全（未点击——refFileKeys 为展示占位） | 修后-3004-中科院-名册内-谈判文件卡照挂.png |

（同页「暂无邀请书」＝136j 修复后名册外口径，佐证两票一致。走查只读＋fetch 登出。）

## 四、独立评审

全新上下文评审者进行中，结论待补。
