# 投标情况三项操作记录供应商 IP 设计（2026-12-07）

## 背景与目标

:3005 公告发布中心 → 采购公告 → 「投标情况」（列表弹窗 + 详情卡片）显示每家供应商的三项参与状态：下载采购文件 / 确认意向 / 标书状态。用户要求记录供应商在这三项操作时的 IP 地址，并在投标情况界面直接可见。

**现状**：三张业务表（`BidDocumentAccess` / `SupplierBidIntent` / `SupplierBidSubmission`）均无 IP 列；但后端 OperationLog 已对这三类请求逐条记 IP（`GET /supplier-portal/bid-documents/:announcementId/download`、`POST /supplier-portal/bid-projects/:id/confirm-intent`、`POST /supplier-portal/bid-submissions/:projectId/submit` 均不在操作日志排除表），admin 可在 :3005「系统管理 → 操作日志」事后按用户/路径筛查。差距仅在于：业务表没落 IP、投标情况界面看不到、操作日志页 admin 专属且不按供应商聚合。

**目标**：三项操作各落「最近一次操作 IP」到业务列，随 `getParticipants` 响应透出，公告侧两个展示面直接显示。内部角色（staff/leader/bid_host/admin）均可见。

## 数据模型

三个 nullable 新列，无存量回填：

| 表 | 新列 | 语义 |
|----|------|------|
| `BidDocumentAccess` | `lastDownloadIp String?` | 最近一次下载采购文件的 IP（与 `lastDownloadAt` 同步刷新） |
| `SupplierBidIntent` | `confirmedIp String?` | 首次确认意向的 IP（幂等 upsert 的 update 分支本就不刷新——与 `confirmedAt`「单向承诺以首次为准」同口径） |
| `SupplierBidSubmission` | `submittedIp String?` | 最近一次递交的 IP（撤回后重投随 `submittedAt` 刷新） |

**统一规则：IP 与各自的时间戳同生共死**——时间戳刷新它就刷新、时间戳不动它就不动。

迁移：纯 nullable 加列。本地库有 drift，走 `migrate diff`（或 `--create-only`）→ `prisma db execute` → `prisma migrate resolve --applied`，勿 `migrate dev`。

## 写点（3 处）

控制器三处签名均已带 `@Request() req`，取 `getClientIp(req)`（`apps/api/src/common/client-ip.util.ts`，操作日志同款）传入服务层：

1. **下载**：`BidDocumentService.downloadForSupplier` 下载事务里的 `bidDocumentAccess.upsert`（`bid-document.service.ts`，`downloadCount` 自增那一处）——update / create 两分支都带 `lastDownloadIp`。控制器 `downloadBidDocument` 传参。注意：`bid-document.service.ts` 里另有三处 `bidDocumentAccess.upsert`（资格校验 / 付费 / 预检），那些不产生下载、不落 IP。
2. **意向**：`SupplierPortalService.confirmBidIntent` 的 upsert（`supplier-portal.service.ts`，`update: {}` 幂等处）——仅 create 分支加 `confirmedIp`。
3. **递交**：`submitBid` 事务内 `supplierBidSubmission` 的 create / update 两分支（`supplier-portal.service.ts`，`status: 'submitted', submittedAt: now` 一带）加 `submittedIp`。

**不落的路径**（按同生共死规则自然推出）：
- 草稿保存（`saveBidDraft`）——草稿不是递交；
- v3 补传（版本推进）——该路径只推进 `revision`、不动 `submittedAt`，故不刷 `submittedIp`（补传端点 POST 照记操作日志，事后可查）。

## 读端

`AnnouncementService.getParticipants` 的 `SupplierRow` 增加 `lastDownloadIp` / `confirmedIp` / `submittedIp` 三字段，合并时各自从源行（downloaders / intents / submissions）取值，随响应透出。`GET /announcements/project/:projectCode/participants` 复用 `getParticipants`，自动获得同款字段。

## 前端展示（公告侧两个面）

1. **列表页「投标情况」弹窗**（`apps/web/src/app/(main)/notice/page.tsx`）：三状态列（下载 / 意向 / 标书状态）在现有 10px 时间行下追加一行 IP（10px、muted、等宽/`tabular-nums`），字段 null 不渲染。下载列已有的「· N次」extra 保持不动，IP 独立成行不与之互斥。
2. **公告详情卡片**（`apps/web/src/app/(main)/notice/[id]/page.tsx` ReadOnlyView）：副行各段括号附 IP——`最近下载 …（1.2.3.4）`、`意向确认于 …（1.2.3.4）`、`递交于 …（1.2.3.4）`，仅对应字段非空时追加。
3. `apps/web/src/lib/api/announcement.ts` 的 `Participant` 接口加三个可选字段（`lastDownloadIp?` / `confirmedIp?` / `submittedIp?`，`string | null`）。

**不改**：项目详情面板「供应商参与」（经 `getProjectParticipants` 复用 `getParticipants` 响应，已随带三个 IP 字段，展示后续按需）；开标确认面板（数据来自 `bid.service.ts` 的独立显式 select 查询，不含 IP，无需处理）；供应商端任何页面（IP 属内部管理面信息，不对供应商展示——供应商门户整行回传投递行的查询一律 `omit: { submittedIp: true }`，见 `supplier-portal.service.ts`）。

## 存量与历史分工

- 存量行字段为 null → 前端不渲染，界面显示与现状一致；**不做回填**。
- 业务列只留**最近一次** IP；要查某家全部历史（多次下载换 IP、重投前后 IP），admin 走操作日志页（在线 180 天 + MinIO 归档 15 年）。此分工为设计定论，防将来误把业务列当完整流水。

## 合规口径

IP 明文落列，与 OperationLog 同口径（`LOG_PII_MASK` 只打码手机号/身份证/银行卡/邮箱，不含 IP；操作日志本就明文记 IP）。不进 `FIELD_ENC_SECRET` 加密域。记录操作 IP 属网络日志留存的常规义务，对 staff/leader 展示属采购操作留痕正当用途。生产 `TRUST_PROXY=1` 已保证反代后取到真实客户端 IP；dev 环境为回环地址属预期。

业务列的 IP 取自请求头（`getClientIp`，X-Forwarded-For 最左段），**不作证据采信、以网关日志为准**；格式未经校验，异常值以操作日志交叉核对。

## 测试

- `bid-document.service.spec.ts`：下载落 IP——新建行带 `lastDownloadIp`、再次下载刷新。
- `supplier-portal` 相关 spec：`confirmBidIntent` 首次落 `confirmedIp`、重复确认不刷；`submitBid` create/update 两分支落 `submittedIp`；草稿保存不落。
- `announcement.service.spec.ts`：`getParticipants` 透出三字段（含 null 缺省）。
- `supplier-portal.service.spec.ts`「submittedIp 不向供应商透出」：供应商门户整行回传投递行的六处查询均带 `omit: { submittedIp: true }`（mock 按查询参数模拟 omit 语义，服务漏传即红）。
- 迁移为纯加列，无数据搬运。
