# 投标情况三项操作记录供应商 IP 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 供应商下载采购文件 / 确认意向 / 递交标书三项操作各落「最近一次操作 IP」到业务列，随 `getParticipants` 透出，公告侧两个展示面（列表弹窗 + 详情卡片）直接显示。

**Architecture:** 三个 nullable 业务列（IP 与各自时间戳同生共死）→ 三个写点由控制器传 `getClientIp(req)` → `getParticipants` 合并透出 → web 公告侧渲染。spec：`docs/superpowers/specs/2026-12-07-bid-participants-ip-design.md`。

**Tech Stack:** NestJS 11 + Prisma（apps/api）、Next.js 16 + React 19（apps/web）、jest。

## Global Constraints

- IP 取值唯一工具：`getClientIp(req)`（`apps/api/src/common/client-ip.util.ts`，`import { getClientIp } from '../common/client-ip.util'`）——勿自写 header 解析。
- **IP 与时间戳同生共死**：`lastDownloadAt` 刷则 `lastDownloadIp` 刷；`confirmedAt` 幂等不刷（upsert `update: {}` 保持空对象）则 `confirmedIp` 也只落首次；`submittedAt` 刷则 `submittedIp` 刷。草稿保存、v3 补传（版本推进不动 `submittedAt`）不落 IP。
- 本地库有 migration drift：**禁止 `prisma migrate dev`**（会要求 reset）。走手写 SQL → `db execute` → `migrate resolve --applied`。
- 改 `schema.prisma` 后提交前必须 `cd apps/api && npx prisma validate`（validate 失败会让 `prisma generate` 静默失败、client 停旧版，连锁假报错）。
- `bid-document.service.ts` 里共有四处 `bidDocumentAccess.upsert`（资格校验/付费/预检/下载计数）——**只有下载计数那一处（`downloadCount` 自增的 `$transaction` 内）落 IP**，其余三处不产生下载、不动。
- 存量行 IP 为 null，前端不渲染（不回填）；业务列只留最近一次，完整历史在 admin 操作日志页——此分工勿在代码里另做「IP 历史」存储。
- 前端 IP 展示样式跟随现有 `StatusTime` 的 10px 小字形态；不加新 UI 组件库、不动其他门户。
- 每个 Task 结束提交一次，提交信息 `feat(participants-ip):` 前缀，只 add 自己改的文件（禁 `git add -A`）。

---

### Task 1: Prisma schema 三列 + 迁移

**Files:**
- Modify: `apps/api/prisma/schema.prisma`（三个 model）
- Create: `apps/api/prisma/migrations/20261207160000_bid_participants_ip/migration.sql`

**Interfaces:**
- Produces: Prisma client 新增可空标量字段 `BidDocumentAccess.lastDownloadIp` / `SupplierBidIntent.confirmedIp` / `SupplierBidSubmission.submittedIp`（后续任务的服务层代码与测试依赖它们存在于 client 类型中）。

- [ ] **Step 1: schema.prisma 三处加字段**

`model BidDocumentAccess`（schema.prisma:2124）——`lastDownloadAt` 行后加：

```prisma
  lastDownloadAt DateTime?
  lastDownloadIp String? // 最近一次下载采购文件的供应商 IP（2026-12-07 投标情况留痕，与 lastDownloadAt 同步刷新）
```

`model SupplierBidIntent`（schema.prisma:552）——`confirmedAt` 行后加：

```prisma
  confirmedAt DateTime   @default(now())
  confirmedIp String? // 首次确认参与意向的供应商 IP——与 confirmedAt「单向承诺以首次为准」同口径，幂等重认不刷新
```

`model SupplierBidSubmission`（schema.prisma:2146）——`serverSubmittedAt` 行后加：

```prisma
  serverSubmittedAt     DateTime? // 服务端权威提交时间（审计信任锚点）
  submittedIp           String? // 最近一次递交的供应商 IP（撤回重投随 submittedAt 刷新；草稿/补传不落）
```

- [ ] **Step 2: 校验 schema + 重建 client**

Run（在 `apps/api` 下）: `npx prisma validate && npx prisma generate`
Expected: `The schema ... is valid`；generate 成功无 PXXX 报错。

- [ ] **Step 3: 写迁移 SQL 并应用**

创建 `apps/api/prisma/migrations/20261207160000_bid_participants_ip/migration.sql`：

```sql
-- 投标情况三项操作记录供应商 IP（spec docs/superpowers/specs/2026-12-07-bid-participants-ip-design.md）
ALTER TABLE "BidDocumentAccess" ADD COLUMN "lastDownloadIp" TEXT;
ALTER TABLE "SupplierBidIntent" ADD COLUMN "confirmedIp" TEXT;
ALTER TABLE "SupplierBidSubmission" ADD COLUMN "submittedIp" TEXT;
```

应用（在 `apps/api` 下，本地库有 drift 禁 `migrate dev`）：

```bash
npx prisma db execute --file prisma/migrations/20261207160000_bid_participants_ip/migration.sql --schema prisma/schema.prisma
npx prisma migrate resolve --applied 20261207160000_bid_participants_ip
npx prisma migrate status
```

Expected: db execute 无输出成功；resolve `migration ... marked as applied`；status 显示 `Database schema is up to date`（无 pending）。

- [ ] **Step 4: 提交**

```bash
git add apps/api/prisma/schema.prisma apps/api/prisma/migrations/20261207160000_bid_participants_ip/migration.sql
git commit -m "feat(participants-ip): 三业务表加 IP 列（下载/意向/递交）+ 迁移"
```

---

### Task 2: 下载写点（bid-document.service + 控制器传 IP）

**Files:**
- Modify: `apps/api/src/announcement/bid-document.service.ts:451,496`
- Modify: `apps/api/src/supplier-portal/supplier-portal.controller.ts:811`
- Test: `apps/api/src/announcement/bid-document.service.spec.ts`（「公告轨下载落名册」describe 内）

**Interfaces:**
- Consumes: `getClientIp(req): string | null`（既有 util）；Task 1 的 `lastDownloadIp` 列。
- Produces: `downloadForSupplier(announcementId: string, supplierId: string, password?: string, ip?: string | null)` —— 第 4 参可选，既有调用方（本控制器与既有测试）不传不受影响。

- [ ] **Step 1: 写失败测试**

在 `bid-document.service.spec.ts` 的 `describe('downloadForSupplier — 公告轨下载落名册（三门户审查 P1-3，2026-11-19）', ...)` 内（「doc 挂项目 → 落名册」用例之后）加：

```ts
    it('下载计数 upsert 落 lastDownloadIp（2026-12-07 投标情况留痕——update/create 两分支同源）', async () => {
      const { svc, prisma } = mk({
        supplier: { findUnique: jest.fn().mockResolvedValue({ name: '供应商甲' }) },
        bidSupplier: { findFirst: jest.fn().mockResolvedValue(null), upsert: jest.fn().mockResolvedValue({}) },
      });
      const { restore } = setupDoc(prisma, null);
      try {
        await svc.downloadForSupplier('a1', 's-1', undefined, '203.0.113.9');
        expect(prisma.bidDocumentAccess.upsert).toHaveBeenCalledWith(expect.objectContaining({
          where: { documentId_supplierId: { documentId: 'd1', supplierId: 's-1' } },
          update: expect.objectContaining({ lastDownloadIp: '203.0.113.9' }),
          create: expect.objectContaining({ lastDownloadIp: '203.0.113.9' }),
        }));
      } finally { restore(); }
    });
```

- [ ] **Step 2: 跑测试确认失败**

Run（在 `water-erp` 根）: `pnpm --filter api test -- bid-document.service.spec`
Expected: FAIL —— 新用例 `lastDownloadIp` 断言不匹配（upsert 未带该键）。

- [ ] **Step 3: 实现**

`bid-document.service.ts:451` 签名加第 4 参：

```ts
  async downloadForSupplier(announcementId: string, supplierId: string, password?: string, ip?: string | null): Promise<{ buffer: Buffer; fileName: string; mimeType: string }> {
```

下载计数 `$transaction` 内的 upsert（`bid-document.service.ts:496`，**注意是 `downloadCount: { increment: 1 }` 这一处**）：

```ts
      this.prisma.bidDocumentAccess.upsert({
        where: { documentId_supplierId: { documentId: doc.id, supplierId } },
        update: { downloadCount: { increment: 1 }, lastDownloadAt: new Date(), lastDownloadIp: ip ?? null },
        create: { documentId: doc.id, supplierId, eligible: true, downloadCount: 1, lastDownloadAt: new Date(), lastDownloadIp: ip ?? null },
      }),
```

控制器 `supplier-portal.controller.ts` 顶部加 import，`:811` 调用传 IP：

```ts
import { getClientIp } from '../common/client-ip.util';
```

```ts
    const { buffer, fileName, mimeType } = await this.bidDocumentService.downloadForSupplier(announcementId, supplierId, password, getClientIp(req));
```

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm --filter api test -- bid-document.service.spec`
Expected: PASS（全部用例，含既有「落名册」三用例不回归）。

- [ ] **Step 5: 提交**

```bash
git add apps/api/src/announcement/bid-document.service.ts apps/api/src/announcement/bid-document.service.spec.ts apps/api/src/supplier-portal/supplier-portal.controller.ts
git commit -m "feat(participants-ip): 采购文件下载计数落 lastDownloadIp"
```

---

### Task 3: 意向 + 递交写点（supplier-portal.service + 控制器两处）

**Files:**
- Modify: `apps/api/src/supplier-portal/supplier-portal.service.ts:2031`（confirmBidIntent）、`:2386`（submitBid 签名与转发）、`:2771`（submitBidV3）、`:2909/:2915`（事务内 create/update）
- Modify: `apps/api/src/supplier-portal/supplier-portal.controller.ts:488`（confirm-intent）、`:589`（submit）
- Test: `apps/api/src/supplier-portal/supplier-portal.service.spec.ts`（confirmBidIntent describe 内）、`apps/api/src/ca/ca-v3-submit.spec.ts`

**Interfaces:**
- Consumes: `getClientIp`；Task 1 的 `confirmedIp` / `submittedIp` 列。
- Produces: `confirmBidIntent(supplierId: string, projectId: string, ip?: string | null)`；`submitBid(supplierId: string, projectId: string, data: BidSubmissionData, ip?: string | null)`（内部转发给 `submitBidV3(..., ip)`）。

- [ ] **Step 1: 写意向失败测试**

`supplier-portal.service.spec.ts` 的 `describe('confirmBidIntent（2026-11-12 意向确认）', ...)` 内（「公开项目+可见+窗口内」用例之后）加：

```ts
    it('首次确认落 confirmedIp、重复确认不刷新（IP 与 confirmedAt 同口径，2026-12-07）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue(baseProject);
      prisma.bidDocument.findFirst.mockResolvedValue({ accessScope: 'OPEN' });
      mockVisible();
      prisma.supplier.findUnique.mockResolvedValue({ status: 'APPROVED' });
      prisma.supplierBidIntent.upsert.mockResolvedValue({ confirmedAt: new Date('2026-12-07T01:00:00Z') });
      await service.confirmBidIntent('s1', 'p1', '198.51.100.7');
      expect(prisma.supplierBidIntent.upsert).toHaveBeenCalledWith(expect.objectContaining({
        create: expect.objectContaining({ projectId: 'p1', supplierId: 's1', confirmedIp: '198.51.100.7' }),
        update: {}, // 幂等：重复确认不刷新首次 IP
      }));
    });
```

- [ ] **Step 2: 写递交失败测试**

`ca-v3-submit.spec.ts`：先把 `call` 助手改为带 IP（既有用例不受影响——`ip` 是可选参）：

```ts
  const call = (over: Record<string, any> = {}) =>
    mkSvc(prisma).submitBid('sup-1', 'proj-1', {
      operationId: 'op-1', signatureFormat: 'scca-pkcs7-base64', signP7: 'MII.', ...over,
    } as any, '192.0.2.10');
```

再在 `describe('submitBidV3（评审修复轮）', ...)` 末尾加两个用例：

```ts
  test('递交落 submittedIp：首投 create 分支（2026-12-07 投标情况留痕）', async () => {
    await call();
    expect(t.supplierBidSubmission.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'submitted', submittedIp: '192.0.2.10' }),
    }));
  });

  test('递交落 submittedIp：撤回重投 update 分支', async () => {
    t.supplierBidSubmission.findUnique.mockResolvedValue({ id: 'sub-1', revision: 1, status: 'withdrawn' });
    await call();
    expect(t.supplierBidSubmission.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'submitted', submittedIp: '192.0.2.10' }),
    }));
  });
```

- [ ] **Step 3: 跑测试确认失败**

Run: `pnpm --filter api test -- supplier-portal.service.spec ca-v3-submit.spec`
Expected: FAIL —— 新增三用例的 `confirmedIp` / `submittedIp` 断言不匹配。

- [ ] **Step 4: 实现**

`supplier-portal.service.ts`：

(a) `:2031` 签名 + upsert create 分支（`update: {}` 注释与空对象**原样保留**）：

```ts
  async confirmBidIntent(supplierId: string, projectId: string, ip?: string | null) {
```

```ts
    const intent = await this.prisma.supplierBidIntent.upsert({
      where: { projectId_supplierId: { projectId, supplierId } },
      update: {}, // 幂等：重复确认不刷新 confirmedAt（单向承诺以首次为准）
      create: { projectId, supplierId, confirmedIp: ip ?? null },
      select: { confirmedAt: true },
    });
```

(b) `:2386` `submitBid` 签名加 `ip?: string | null`，`:2429` 附近 dual-v3 转发改：

```ts
    if (data.operationId && data.signatureFormat === 'scca-pkcs7-base64' && data.signP7) {
      return this.submitBidV3(supplierId, projectId, data, ip);
    }
```

(c) `:2771` `submitBidV3` 签名加 `ip?: string | null`；事务内两分支（`:2909` 附近，`status: 'submitted'` 同一 data 对象）：

```ts
        if (!sub) {
          sub = await tx.supplierBidSubmission.create({
            data: { supplierId, projectId, status: 'submitted', submittedAt: now, serverSubmittedAt: now, submittedIp: ip ?? null } as any,
          });
        } else {
          await tx.supplierBidSubmission.update({
            where: { id: sub.id },
            data: { status: 'submitted', submittedAt: now, serverSubmittedAt: now, submittedIp: ip ?? null } as any,
          });
        }
```

（草稿保存 `saveBidDraft`、v3 补传的版本推进 update **均不动**——它们不刷 `submittedAt`。）

控制器 `supplier-portal.controller.ts`（Task 2 已 import `getClientIp`；若本任务先于 Task 2 执行则自行补同一 import）：

```ts
    return this.portalService.confirmBidIntent(supplierId, id, getClientIp(req));
```

```ts
    return this.portalService.submitBid(supplierId, projectId, dto, getClientIp(req));
```

- [ ] **Step 5: 跑测试确认通过**

Run: `pnpm --filter api test -- supplier-portal.service.spec ca-v3-submit.spec`
Expected: PASS（含既有 confirmBidIntent/submitBidV3 全部用例不回归）。

- [ ] **Step 6: 提交**

```bash
git add apps/api/src/supplier-portal/supplier-portal.service.ts apps/api/src/supplier-portal/supplier-portal.controller.ts apps/api/src/supplier-portal/supplier-portal.service.spec.ts apps/api/src/ca/ca-v3-submit.spec.ts
git commit -m "feat(participants-ip): 意向确认落 confirmedIp、递交落 submittedIp"
```

---

### Task 4: getParticipants 透出三 IP 字段

**Files:**
- Modify: `apps/api/src/announcement/announcement.service.ts:2500-2660`（getParticipants）
- Test: `apps/api/src/announcement/announcement.service.spec.ts`（文末新 describe）

**Interfaces:**
- Consumes: Task 1 的三列（Prisma client 类型）。
- Produces: `getParticipants` 响应的 `suppliers[]` 每行多三个可空字段 `lastDownloadIp / confirmedIp / submittedIp`（`string | null`）；`GET /announcements/:id/participants` 与 `GET /announcements/project/:projectCode/participants` 同步获得（后者复用前者）。Task 5 的前端 `Participant` 接口按此扩展。

- [ ] **Step 1: 写失败测试**

`announcement.service.spec.ts` 文末加（prisma mock 形状照抄「标题兜底公司闸」describe 的 `beforeEach`）：

```ts
describe('AnnouncementService — getParticipants IP 透出（2026-12-07）', () => {
  let service: AnnouncementService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      announcement: { findUnique: jest.fn() },
      bidProject: { findUnique: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) },
      procurementProject: { findUnique: jest.fn().mockResolvedValue(null) },
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn() },
      bidSupplier: { findMany: jest.fn().mockResolvedValue([]) },
      supplierBidSubmission: { findMany: jest.fn().mockResolvedValue([]) },
      supplierBidIntent: { findMany: jest.fn().mockResolvedValue([]) },
      bidDocument: { findUnique: jest.fn().mockResolvedValue(null) },
      bidDocumentAccess: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnnouncementService,
        { provide: PrismaService, useValue: prisma },
        { provide: AnnouncementAiService, useValue: {} },
        { provide: SunshinePushService, useValue: { onPublish: jest.fn() } },
      ],
    }).compile();
    service = module.get(AnnouncementService);
  });

  it('三源 IP 各归各位、缺省 null：下载/意向/递交互不串列', async () => {
    prisma.announcement.findUnique.mockResolvedValue({
      id: 'ann1', type: 'BID_NOTICE', title: '某公告', relatedProjectCode: 'C1', companyId: null,
    });
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'bp-1', name: '项目', projectCode: 'C1', stage: 'SUBMIT', deadline: null });
    prisma.bidDocument.findUnique.mockResolvedValue({ id: 'doc-1' });
    prisma.bidDocumentAccess.findMany.mockResolvedValue([
      { supplierId: 's1', supplier: { name: '甲', tags: [] }, lastDownloadAt: new Date('2026-12-07T01:00:00Z'), downloadCount: 2, lastDownloadIp: '1.1.1.1' },
    ]);
    prisma.supplierBidSubmission.findMany.mockResolvedValue([
      { supplierId: 's1', status: 'submitted', submittedAt: new Date('2026-12-07T02:00:00Z'), submittedIp: '3.3.3.3' },
    ]);
    prisma.supplierBidIntent.findMany.mockResolvedValue([
      { supplierId: 's2', confirmedAt: new Date('2026-12-07T03:00:00Z'), confirmedIp: '2.2.2.2', supplier: { name: '乙', tags: [] } },
    ]);
    const r = await service.getParticipants('ann1');
    const jia = r.suppliers.find((s: any) => s.supplierName === '甲')!;
    expect(jia.lastDownloadIp).toBe('1.1.1.1');
    expect(jia.submittedIp).toBe('3.3.3.3');
    expect(jia.confirmedIp).toBeNull(); // 甲没确认过意向
    const yi = r.suppliers.find((s: any) => s.supplierName === '乙')!;
    expect(yi.confirmedIp).toBe('2.2.2.2');
    expect(yi.lastDownloadIp).toBeNull();
    expect(yi.submittedIp).toBeNull();
  });

  it('存量行无 IP → 字段 null 透出（前端按 null 不渲染）', async () => {
    prisma.announcement.findUnique.mockResolvedValue({
      id: 'ann2', type: 'BID_NOTICE', title: '某公告', relatedProjectCode: 'C2', companyId: null,
    });
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'bp-2', name: '项目', projectCode: 'C2', stage: 'SUBMIT', deadline: null });
    prisma.bidDocument.findUnique.mockResolvedValue({ id: 'doc-2' });
    prisma.bidDocumentAccess.findMany.mockResolvedValue([
      { supplierId: 's1', supplier: { name: '甲', tags: [] }, lastDownloadAt: new Date('2026-12-06T01:00:00Z'), downloadCount: 1, lastDownloadIp: null },
    ]);
    const r = await service.getParticipants('ann2');
    expect(r.suppliers[0].lastDownloadIp).toBeNull();
    expect(r.suppliers[0].confirmedIp).toBeNull();
    expect(r.suppliers[0].submittedIp).toBeNull();
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter api test -- announcement.service.spec`
Expected: FAIL —— `lastDownloadIp` / `confirmedIp` / `submittedIp` 为 `undefined` ≠ `null`（或类型不存在编译错）。

- [ ] **Step 3: 实现**

`announcement.service.ts` `getParticipants` 内：

(a) `SupplierRow` 类型加三字段（`:2504` 附近）：

```ts
    type SupplierRow = {
      supplierName: string;
      tags: string[];
      lastDownloadAt: Date | null;
      downloadCount: number;
      submitted: boolean;
      withdrawn: boolean;
      submittedAt: Date | null;
      intentConfirmedAt: Date | null;
      // 2026-12-07 投标情况 IP 留痕：三源各归各位，null=未发生/存量无值
      lastDownloadIp: string | null;
      confirmedIp: string | null;
      submittedIp: string | null;
    };
```

(b) 局部类型声明（`:2588` 附近）——`submissions` 加 `submittedIp`，`intents` 加 `confirmedIp`：

```ts
    let submissions: { supplierId: string; status: string; submittedAt: Date | null; submittedIp: string | null }[] = [];
    let intents: { supplierId: string; confirmedAt: Date; confirmedIp: string | null; supplier: { name: string; tags: string[] } }[] = [];
```

(c) 查询 select 补列——`supplierBidSubmission.findMany` 的 `select` 加 `submittedIp: true`（`supplierBidIntent`/`bidDocumentAccess` 均无 select、整行返回自动带）。

(d) 合并三处 `rowMap.set` / 意向补行——下载者循环（`:2610`）：

```ts
      rowMap.set(sid, {
        supplierName: d.supplier.name,
        tags: d.supplier.tags ?? [],
        lastDownloadAt: d.lastDownloadAt,
        downloadCount: d.downloadCount,
        submitted: sub?.status === 'submitted' || (bs?.submitStatus === '已提交') || false,
        withdrawn: sub?.status === 'withdrawn' || false,
        submittedAt: sub?.submittedAt ?? null,
        intentConfirmedAt: null,
        lastDownloadIp: d.lastDownloadIp ?? null,
        confirmedIp: null,
        submittedIp: sub?.submittedIp ?? null,
      });
```

名册循环（`:2631`）同构加 `lastDownloadIp: null, confirmedIp: null, submittedIp: sub?.submittedIp ?? null,`。

意向循环（`:2649`）——命中既有行补 IP：

```ts
      const row = rowMap.get(it.supplierId);
      if (row) {
        row.intentConfirmedAt = it.confirmedAt;
        row.confirmedIp = it.confirmedIp ?? null;
        continue;
      }
```

意向-only 补行的 `rowMap.set` 加 `lastDownloadIp: null, confirmedIp: it.confirmedIp ?? null, submittedIp: sub?.submittedIp ?? null,`。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm --filter api test -- announcement.service.spec`
Expected: PASS（既有 getParticipants 用例不回归）。

- [ ] **Step 5: 提交**

```bash
git add apps/api/src/announcement/announcement.service.ts apps/api/src/announcement/announcement.service.spec.ts
git commit -m "feat(participants-ip): getParticipants 透出三项操作 IP"
```

---

### Task 5: 前端两展示面 + Participant 类型

**Files:**
- Modify: `apps/web/src/lib/api/announcement.ts:222`（Participant 接口）
- Modify: `apps/web/src/app/(main)/notice/page.tsx:782`（StatusTime）、`:743/:749/:758`（三状态列）
- Modify: `apps/web/src/app/(main)/notice/[id]/page.tsx:534-538`（详情卡片副行）

**Interfaces:**
- Consumes: Task 4 响应字段 `lastDownloadIp / confirmedIp / submittedIp`（`string | null`）。

- [ ] **Step 1: Participant 接口加字段**

`apps/web/src/lib/api/announcement.ts` `Participant` 接口（`intentConfirmedAt` 之后）：

```ts
  /** 参与意向确认时间（2026-11-12；null=未确认） */
  intentConfirmedAt?: string | null;
  /** 三项操作最近一次 IP（2026-12-07；null=未发生/存量无值——不渲染） */
  lastDownloadIp?: string | null;
  confirmedIp?: string | null;
  submittedIp?: string | null;
```

- [ ] **Step 2: 列表弹窗三状态列显示 IP**

`notice/page.tsx` `StatusTime`（`:782`）加 `ip` 参，时间行下追加等宽小字行：

```tsx
function StatusTime({ iso, extra, ip }: { iso?: string | null; extra?: string; ip?: string | null }) {
  if (!iso) return <span className="text-[10px] text-[var(--muted-foreground)]/40">—</span>;
  const d = new Date(iso);
  return (
    <>
      <span className="text-[10px] tabular-nums text-[var(--muted-foreground)]">
        {d.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })}{' '}
        {d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}{extra}
      </span>
      {ip && <span className="text-[10px] tabular-nums text-[var(--muted-foreground)]/70">{ip}</span>}
    </>
  );
}
```

三处调用传 `ip`（`:743` 下载列的 `extra`「· N次」保持不动）：

```tsx
<StatusTime iso={s.lastDownloadAt} extra={s.downloadCount > 1 ? ` · ${s.downloadCount}次` : undefined} ip={s.lastDownloadIp} />
```

```tsx
<StatusTime iso={s.intentConfirmedAt} extra={undefined} ip={s.confirmedIp} />
```

```tsx
<StatusTime iso={s.submittedAt} extra={undefined} ip={s.submittedIp} />
```

- [ ] **Step 3: 详情卡片副行括号附 IP**

`notice/[id]/page.tsx` ReadOnlyView 供应商行副行（`:534-538`）：

```tsx
                      <p className="text-[11px] leading-snug text-[var(--muted-foreground)]">
                        {s.lastDownloadAt ? `最近下载 ${new Date(s.lastDownloadAt).toLocaleString('zh-CN')}${s.lastDownloadIp ? `（${s.lastDownloadIp}）` : ''}` : '未下载过采购文件'}
                        {s.intentConfirmedAt && ` · 意向确认于 ${new Date(s.intentConfirmedAt).toLocaleString('zh-CN')}${s.confirmedIp ? `（${s.confirmedIp}）` : ''}`}
                        {s.downloadCount > 0 && ` · ${s.downloadCount} 次`}
                        {s.submittedAt && ` · 递交于 ${new Date(s.submittedAt).toLocaleString('zh-CN')}${s.submittedIp ? `（${s.submittedIp}）` : ''}`}
                      </p>
```

- [ ] **Step 4: 验证**

Run（在 `water-erp` 根）:

```bash
pnpm --filter web exec tsc --noEmit
bash scripts/copy-lint.sh
node scripts/check-hand-class-color.mjs --ci
```

Expected: 三项全绿（IP 行颜色走 `text-[var(--muted-foreground)]/70` 工具类——与既有 `/40` 同款写法，不触手写类）。

- [ ] **Step 5: 提交**

```bash
git add apps/web/src/lib/api/announcement.ts "apps/web/src/app/(main)/notice/page.tsx" "apps/web/src/app/(main)/notice/[id]/page.tsx"
git commit -m "feat(participants-ip): 投标情况弹窗与详情卡片显示三项操作 IP"
```

---

## 收尾验证（全量）

- [ ] `pnpm --filter api test -- bid-document.service.spec supplier-portal.service.spec ca-v3-submit.spec announcement.service.spec` 全绿
- [ ] `cd apps/api && npx prisma migrate status` 干净
- [ ] （可选，需 dev 链在跑时）:3005 打开一条 BID_NOTICE 公告「投标情况」——存量行显示与现状一致（IP 行不出现）；:3004 下载一次采购文件 / 确认意向 / 递交后回到 :3005，对应行出现 IP。注意：验证登录勿用正在被用户使用的账号（单设备登录会踢会话）。
