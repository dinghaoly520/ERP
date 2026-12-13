# 供应商详情「画像与动态」全量行为时间轴 + 审批人结构化栏 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `GET /supplier/:id/timeline` 从「节点+时间」升级为供应商全行为时间轴——审批类事件带结构化审批人（actor），补齐撤回/变更转正提交/归属公司链审批/邀请回执/意向/投标/澄清/异议/评标结果/通知书签收等全部行为事件；:3005 前端渲染审批人栏。

**Architecture:** 后端以 AuditLog 为主源（补 user.role 联查）+ 各行为域一手业务表（自带精确时间戳），单一读端 `getSupplierTimeline` 聚合 ~15 个轻查询并发执行；前端 `timeline.tsx` 的 typeConfig 扩展 actorLabel 并渲染 actor 栏。spec：`docs/superpowers/specs/2026-12-10-supplier-timeline-actor-design.md`。

**Tech Stack:** NestJS 11 + Prisma（apps/api）、Next.js 16 + React 19（apps/web）、jest 单测。

## Global Constraints

- 事件契约：`{ type, label, detail, at, grade?, actor?: { name, role? } }`——响应只增可选字段与新 type，向后兼容。
- 供应商自提交事件（注册/重新提交/撤回/变更提交/转正提交/投递/报价/回执自答/意向确认）**不设 actor**；`actorOf` 对 `role==='supplier'` 的账号一律返回 undefined（供应商账号 username=信用代码，不进界面）。
- **唱标金额单位铁律**：投递报价 `SupplierBidSubmission.bidPrice` 在 dual-v2/v3 轨以万元入库——必须经 `formatAmountWithUnit(raw, unitHint)` 自含单位直出，`unitHint = envelopeVersion 为 dual-v2/dual-v3 ? '万元' : null`；`BidQuote.quotePrice`/`BidEvaluationResult.bidPrice` 是元（`¥` 直显）。禁止裸数字渲染。
- 中文文案：角色经 `apps/web/src/lib/role-labels.ts` 的 `ROLE_LABELS` 映射（领导/员工/管理员/供应商）；状态枚举经 `@water-erp/shared` 的 `SUPPLIER_STATUS_LABEL` 映射；不出现英文枚举名。
- 水叮当 PII 访问留痕（中文 action 的 AuditLog）与未知 action 继续被 labelMap 白名单过滤。
- 测试命令均在 `water-erp/` 仓库根执行；api 单测 `pnpm --filter api test -- supplier.timeline`。
- 提交信息前缀 `feat(supplier):`，末尾带 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。

---

### Task 1: 后端——审批人 actor 栏 + 撤回补录 + 终审细分 + 评价人迁移

**Files:**
- Modify: `apps/api/src/supplier/supplier.service.ts`（getSupplierTimeline ≈4018-4121；approve 审计写点 ≈2537；import 区 ≈第 5 行）
- Test: `apps/api/src/supplier/supplier.timeline-actor.spec.ts`（新建）
- Test: `apps/api/src/supplier/supplier.timeline-dedup.spec.ts`（适配评价 detail 断言）

**Interfaces:**
- Produces: `TimelineEvent.actor?: { name: string; role?: string }`（后端响应字段，Task 4 前端消费）；内部 helper `actorOf(user)`。

- [ ] **Step 1: 新建失败测试 `supplier.timeline-actor.spec.ts`**

```ts
import { SupplierService } from './supplier.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { VerificationService } from '../verification/verification.service';
import { LlmService } from '../local-ai/llm.service';
import { CompanyScopeService } from '../company/company-scope';

/**
 * 供应商全行为时间轴（2026-12-10，spec docs/superpowers/specs/2026-12-10-supplier-timeline-actor-design.md）：
 * 审批类事件必须带审批人（actor 结构化栏，用户裁定「不能只记录节点和时间」）；
 * 撤回注册不再被白名单跳过；评价人迁 actor 栏；水叮当访问留痕等非生命周期审计仍被过滤。
 */
describe('SupplierService.getSupplierTimeline——审批人与行为补全', () => {
  let service: SupplierService;
  let prisma: any;

  const baseSupplier = {
    id: 's1', name: '测试供应商', status: 'APPROVED',
    createdAt: new Date('2026-06-13T10:57:00Z'), updatedAt: new Date('2026-08-12T07:29:00Z'),
    isTemporary: false, industry: null,
  };

  async function make() {
    // 全模型 mock 一次备齐（Task 2/3 的查询渐进落地，未调用的 mock 无害）
    prisma = {
      supplier: { findUnique: jest.fn().mockResolvedValue(baseSupplier) },
      auditLog: { findMany: jest.fn().mockResolvedValue([]) },
      supplierEvaluation: { findMany: jest.fn().mockResolvedValue([]) },
      bidSupplier: { findMany: jest.fn().mockResolvedValue([]) },
      supplierChangeRecord: { findMany: jest.fn().mockResolvedValue([]) },
      supplierCompanyLink: { findMany: jest.fn().mockResolvedValue([]) },
      company: { findMany: jest.fn().mockResolvedValue([]) },
      supplierBidIntent: { findMany: jest.fn().mockResolvedValue([]) },
      supplierBidSubmission: { findMany: jest.fn().mockResolvedValue([]) },
      bidQuote: { findMany: jest.fn().mockResolvedValue([]) },
      bidEvaluationResult: { findMany: jest.fn().mockResolvedValue([]) },
      awardLetterDelivery: { findMany: jest.fn().mockResolvedValue([]) },
      invitationRsvpLog: { findMany: jest.fn().mockResolvedValue([]) },
      bidClarification: { findMany: jest.fn().mockResolvedValue([]) },
      supplierObjection: { findMany: jest.fn().mockResolvedValue([]) },
      supplierBidNoShow: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const { Test } = await import('@nestjs/testing');
    const module = await Test.createTestingModule({
      providers: [
        { provide: CompanyScopeService, useValue: { resolveScope: jest.fn().mockResolvedValue({ all: true }), filter: jest.fn().mockReturnValue({}), assertInScope: jest.fn(), stampFor: jest.fn().mockResolvedValue({}) } },
        SupplierService,
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { create: jest.fn().mockResolvedValue({}), sendToRole: jest.fn(), sendToUser: jest.fn(), resolveActionable: jest.fn().mockResolvedValue({}) } },
        { provide: 'REDIS_CLIENT', useValue: {} },
        { provide: LlmService, useValue: {} },
        { provide: VerificationService, useValue: {} },
      ],
    }).compile();
    service = module.get(SupplierService);
  }

  it('审批事件带 actor（displayName+role），缘由仍进 detail 括号', async () => {
    await make();
    (prisma.auditLog.findMany as jest.Mock).mockResolvedValue([
      { action: 'SUPPLIER_REVIEW_PASSED_STAFF', details: { name: '测试供应商', reason: '资料齐全', nextStage: 'LEADER' }, createdAt: new Date('2026-11-28T06:32:00Z'), userId: 'u1', user: { displayName: '张三', role: 'staff' } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    const ev = r.events.find(e => e.type === 'SUPPLIER_REVIEW_PASSED_STAFF');
    expect(ev).toBeTruthy();
    expect(ev!.label).toBe('初审通过');
    expect(ev!.actor).toEqual({ name: '张三', role: 'staff' });
    expect(ev!.detail).toContain('（资料齐全）');
  });

  it('终审通过按 stage 细分；存量无 stage 仍「审核通过」', async () => {
    await make();
    (prisma.auditLog.findMany as jest.Mock).mockResolvedValue([
      { action: 'SUPPLIER_APPROVED', details: { name: 'x', stage: 'ADMIN', reason: '同意' }, createdAt: new Date('2026-11-30T02:00:00Z'), userId: 'u1', user: { displayName: '管理员甲', role: 'admin' } },
      { action: 'SUPPLIER_APPROVED', details: { name: 'x' }, createdAt: new Date('2026-07-01T02:00:00Z'), userId: 'u1', user: { displayName: '管理员甲', role: 'admin' } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    const labels = r.events.filter(e => e.type === 'SUPPLIER_APPROVED').map(e => e.label);
    expect(labels).toEqual(['终审通过', '审核通过']);
  });

  it('撤回注册不再被跳过；供应商自身动作不带 actor', async () => {
    await make();
    (prisma.auditLog.findMany as jest.Mock).mockResolvedValue([
      { action: 'SUPPLIER_WITHDRAWN', details: { name: '测试供应商', withdrawCount: 1 }, createdAt: new Date('2026-07-01T00:00:00Z'), userId: 'u-sup', user: { displayName: '测试供应商', role: 'supplier' } },
      { action: 'SUPPLIER_RESUBMITTED', details: { name: '测试供应商', note: '补正提交' }, createdAt: new Date('2026-07-02T00:00:00Z'), userId: 'u-sup', user: { displayName: '测试供应商', role: 'supplier' } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    const wd = r.events.find(e => e.type === 'SUPPLIER_WITHDRAWN');
    expect(wd).toBeTruthy();
    expect(wd!.label).toBe('撤回注册申请');
    expect(wd!.detail).toContain('自行撤回');
    expect(wd!.actor).toBeUndefined();
    expect(r.events.find(e => e.type === 'SUPPLIER_RESUBMITTED')!.actor).toBeUndefined();
  });

  it('评价人迁 actor 栏：detail=关联项目名，无项目则「综合履约评价」', async () => {
    await make();
    (prisma.supplierEvaluation.findMany as jest.Mock).mockResolvedValue([
      { finalGrade: 'A', createdAt: new Date('2026-08-12T07:29:00Z'), project: { name: 'XX闸门采购' }, evaluator: { displayName: '王五', role: 'leader' } },
      { finalGrade: 'B', createdAt: new Date('2026-09-12T07:29:00Z'), project: null, evaluator: { displayName: '赵六', role: 'staff' } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    const evals = r.events.filter(e => e.label === '绩效评价');
    expect(evals).toHaveLength(2);
    expect(evals[0].detail).toBe('XX闸门采购');
    expect(evals[0].actor).toEqual({ name: '王五', role: 'leader' });
    expect(evals[1].detail).toBe('综合履约评价');
  });

  it('水叮当访问留痕（中文 action）仍被过滤', async () => {
    await make();
    (prisma.auditLog.findMany as jest.Mock).mockResolvedValue([
      { action: '水叮当明文查看供应商联系人', details: { via: 'assistant-supplier-detail' }, createdAt: new Date('2026-12-01T00:00:00Z'), userId: 'u1', user: { displayName: '张三', role: 'staff' } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    expect(r.events.some(e => e.type === '水叮当明文查看供应商联系人')).toBe(false);
  });

  it('恢复事件 from 状态枚举中文化（不裸出 DISABLED）', async () => {
    await make();
    (prisma.auditLog.findMany as jest.Mock).mockResolvedValue([
      { action: 'SUPPLIER_RESTORED', details: { name: 'x', from: 'DISABLED', reason: '整改完成' }, createdAt: new Date('2026-10-01T00:00:00Z'), userId: 'u1', user: { displayName: '李四', role: 'leader' } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    const ev = r.events.find(e => e.type === 'SUPPLIER_RESTORED')!;
    expect(ev.detail).toBe('从「已停用」恢复（整改完成）');
    expect(ev.actor).toEqual({ name: '李四', role: 'leader' });
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter api test -- supplier.timeline-actor`
Expected: FAIL——`ev.actor` 为 undefined / 撤回事件不存在 / detail 断言不符。

- [ ] **Step 3: 实现——supplier.service.ts 五处修改**

3a. import 行（第 5 行）加 `SUPPLIER_STATUS_LABEL`：

```ts
import { buildSubjectCode, BID_DEADLINE_BEFORE_OPENING_MS, SUPPLIER_STATUS_LABEL } from '@water-erp/shared';
```

3b. `getSupplierTimeline` 内 audit 查询 select 的 user 加 role（原 `user: { select: { displayName: true } }`）：

```ts
      user: { select: { displayName: true, role: true } },
```

3c. evaluations 查询 select 补 project 与 evaluator role：

```ts
      this.prisma.supplierEvaluation.findMany({
        where: { supplierId },
        orderBy: { createdAt: 'asc' },
        select: { finalGrade: true, createdAt: true, project: { select: { name: true } }, evaluator: { select: { displayName: true, role: true } } },
      }),
```

3d. events 类型与 actorOf（放在 `const events: Array<...> = [];` 声明前，类型改带 actor）：

```ts
    const events: Array<{ type: string; label: string; detail: string; at: string; grade?: string; actor?: { name: string; role?: string } }> = [];

    /** 审批人/经办人（2026-12-10）：审批类动态不得只记节点与时间。供应商账号自身动作
     *  不设 actor——动作主体即供应商本身，且供应商账号 username=信用代码不进界面。 */
    const actorOf = (u?: { displayName: string | null; role?: string | null } | null) => {
      if (!u?.displayName || u.role === 'supplier') return undefined;
      return { name: u.displayName, ...(u.role ? { role: u.role } : {}) };
    };
```

3e. #2 审核日志循环重写（保留原有注释语义；labelMap 增撤回；终审细分；from 枚举中文化；push 带 actor）：

```ts
    // #2 审核日志（注册审批、变更审批、状态变更、转正等）——带审批人/经办人（2026-12-10）
    for (const log of auditLogs) {
      const labelMap: Record<string, string> = {
        SUPPLIER_APPROVED: '审核通过',
        // 分级通过（2026-11-25 补录：此前无标签被整条跳过——三级审批的初审/复审里程碑
        // 在生命周期时间线上缺失，与「近期动态」英文泄漏同一批枚举）
        SUPPLIER_REVIEW_PASSED_STAFF: '初审通过',
        SUPPLIER_REVIEW_PASSED_LEADER: '复审通过',
        SUPPLIER_REJECTED: '审核不通过',
        SUPPLIER_RETURNED: '退回补正',
        // 撤回注册（2026-12-10 补录：有审计但此前 labelMap 缺位被整条跳过）
        SUPPLIER_WITHDRAWN: '撤回注册申请',
        SUPPLIER_DISABLED: '停用',
        SUPPLIER_BLACKLIST: '拉黑',
        SUPPLIER_UNBLACKLIST: '解除拉黑',
        SUPPLIER_RESTORED: '恢复',
        SUPPLIER_RESUBMITTED: '重新提交',
        SUPPLIER_REACTIVATED: '重新激活',
        SUPPLIER_CHANGE_APPROVED: '资料变更通过',
        SUPPLIER_CHANGE_REJECTED: '资料变更驳回',
        SUPPLIER_CONVERTED_REGULAR: '转为正式供应商',
        SUPPLIER_TAGS_UPDATED: '业务标签更新',
        SUPPLIER_TAGS_BACKFILL: '业务标签回填',
        SUPPLIER_EVALUATION_UPDATED: '履约评价更新',
        // SUPPLIER_EVALUATION_CREATED 不在此展示：与评价表同事件双写（两次独立写入毫秒级时差），
        // 归 #3 按 ±5s 时间窗配对去重，防止同一次评价出两条
      };
      // 三级终审与旧单级通过同为 SUPPLIER_APPROVED——按 stage 细分（存量无 stage 仍「审核通过」）
      const label = log.action === 'SUPPLIER_APPROVED' && (log.details as any)?.stage === 'ADMIN'
        ? '终审通过'
        : labelMap[log.action];
      if (!label) continue; // 跳过无标签的审计事件（水叮当访问留痕等非供应商动态）
      let detail = label;
      if (log.action === 'SUPPLIER_WITHDRAWN') {
        detail = `${supplier.name} 自行撤回，重新注册将从初审重新走审`;
      }
      const deets = log.details as any;
      if (deets?.field) {
        // 字段中文名归一（2026-10-29）：复用供应商变更词表——旧局部词表缺白名单新字段且裸英文兜底直达时间线
        detail = `${label}：${supplierChangeFieldLabel(deets.field)}`;
      }
      if (deets?.reason) detail += `（${deets.reason}）`;
      // 恢复来源状态中文化（2026-12-10）：SUPPLIER_STATUS_LABEL 映射，不裸出英文枚举
      if (deets?.from) detail = `从「${SUPPLIER_STATUS_LABEL[deets.from] ?? deets.from}」恢复`;
      if (deets?.before && deets?.after) {
        const before = Array.isArray(deets.before) ? deets.before.join('、') || '（空）' : '';
        const after = Array.isArray(deets.after) ? deets.after.join('、') : '';
        detail = `${label}：${before} → ${after}`;
      }
      events.push({ type: log.action, label, detail, at: log.createdAt.toISOString(), actor: actorOf(log.user) });
    }
```

3f. #3 评价事件 actor 迁移（两处 push）：

```ts
      events.push({ type: 'evaluation', label: '绩效评价', detail: e.project?.name ?? '综合履约评价', grade: e.finalGrade, at: e.createdAt.toISOString(), actor: actorOf(e.evaluator) });
```

```ts
      events.push({ type: 'SUPPLIER_EVALUATION_CREATED', label: '绩效评价', detail: '综合履约评价', grade: (l.details as any)?.finalGrade, at: l.createdAt.toISOString(), actor: actorOf(l.user) });
```

3g. `approve()` 终审审计写点（≈2537 行）补 reason：

```ts
      if (userId) await this.audit(userId, 'SUPPLIER_APPROVED', id, { name: supplier.name, stage, reason: trimmed });
```

- [ ] **Step 4: 适配 `supplier.timeline-dedup.spec.ts` 断言**

三处 `评价人：` detail 断言改为（评价表事件与孤儿审计事件 detail 均变）：

```ts
    expect(evals[0].detail).toBe('综合履约评价');
    expect(evals[0].actor).toEqual({ name: '陈源远' });
```

（'无审计日志的评价' 用例的两元素数组改 `['综合履约评价', '综合履约评价']`；孤儿用例同步。mock 的 evaluator 对象不含 role，actor 恰为 `{ name: '陈源远' }`。）

- [ ] **Step 5: 跑测试确认通过**

Run: `pnpm --filter api test -- supplier.timeline`
Expected: PASS（actor 与 dedup 两份 spec 全绿）。

- [ ] **Step 6: Commit**

```bash
git add apps/api/src/supplier/supplier.service.ts apps/api/src/supplier/supplier.timeline-actor.spec.ts apps/api/src/supplier/supplier.timeline-dedup.spec.ts
git commit -m "feat(supplier): 时间轴审批事件带审批人（actor）——撤回补录/终审细分/评价人迁移/枚举中文化（2026-12-10 用户裁定）

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: 后端——变更/转正提交事件 + 归属公司链审批事件

**Files:**
- Modify: `apps/api/src/supplier/supplier.service.ts`（getSupplierTimeline 查询块与事件装配）
- Test: `apps/api/src/supplier/supplier.timeline-actor.spec.ts`（追加用例）
- Test: `apps/api/src/supplier/supplier.timeline-dedup.spec.ts`（make() 补 mock）

**Interfaces:**
- Consumes: Task 1 的 `actorOf`。
- Produces: 事件 type `change_submitted`、`SUPPLIER_LINK_*`（Task 4 typeConfig 消费）。

- [ ] **Step 1: 追加失败测试（supplier.timeline-actor.spec.ts 末尾新 describe 或同 describe 内追加）**

```ts
  it('变更/转正提交事件生成（此前提交动作完全缺位）', async () => {
    await make();
    (prisma.supplierChangeRecord.findMany as jest.Mock).mockResolvedValue([
      { fieldName: 'companyEmail', fieldLabel: '公司邮箱', reason: '邮箱变更', createdAt: new Date('2026-11-20T08:00:00Z') },
      { fieldName: 'convertToRegular', fieldLabel: '临时转正', reason: null, createdAt: new Date('2026-11-22T08:00:00Z') },
    ]);
    const r = await service.getSupplierTimeline('s1');
    const cs = r.events.filter(e => e.type === 'change_submitted');
    expect(cs).toHaveLength(2);
    expect(cs[0].label).toBe('提交变更申请');
    expect(cs[0].detail).toBe('公司邮箱（原因：邮箱变更）');
    expect(cs[0].actor).toBeUndefined();
    expect(cs[1].label).toBe('提交转正申请');
    expect(cs[1].detail).toBe('临时转正');
  });

  it('归属公司链审批事件：公司名 join + 审批人', async () => {
    await make();
    (prisma.supplierCompanyLink.findMany as jest.Mock).mockResolvedValue([
      { id: 'l1', companyId: 'c1' },
    ]);
    (prisma.auditLog.findMany as jest.Mock)
      .mockResolvedValueOnce([]) // #2 supplier 资源审计
      .mockResolvedValueOnce([   // 链审计（第二次调用）
        { action: 'SUPPLIER_LINK_PASSED_STAFF', details: { supplierId: 's1', companyId: 'c1', reason: '同意引入' }, createdAt: new Date('2026-11-25T03:00:00Z'), user: { displayName: '李四', role: 'staff' } },
        { action: 'SUPPLIER_LINK_LEAVE_APPROVED', details: { supplierId: 's1', companyId: 'c1' }, createdAt: new Date('2026-11-26T03:00:00Z'), user: { displayName: '管理员甲', role: 'admin' } },
      ]);
    (prisma.company.findMany as jest.Mock).mockResolvedValue([{ id: 'c1', name: ' 四川水发建设有限公司 ' }]);
    const r = await service.getSupplierTimeline('s1');
    const join = r.events.find(e => e.type === 'SUPPLIER_LINK_PASSED_STAFF')!;
    expect(join.label).toBe('加入公司初审通过');
    expect(join.detail).toBe('公司：四川水发建设有限公司（同意引入）');
    expect(join.actor).toEqual({ name: '李四', role: 'staff' });
    expect(r.events.find(e => e.type === 'SUPPLIER_LINK_LEAVE_APPROVED')!.label).toBe('退出公司审核通过');
  });
```

同时给 `supplier.timeline-dedup.spec.ts` 的 `make()` prisma 对象补两个 mock（服务新增查询后旧 spec 不炸）：

```ts
      supplierChangeRecord: { findMany: jest.fn().mockResolvedValue([]) },
      supplierCompanyLink: { findMany: jest.fn().mockResolvedValue([]) },
      company: { findMany: jest.fn().mockResolvedValue([]) },
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter api test -- supplier.timeline`
Expected: FAIL——`change_submitted` 不存在 / link 事件缺失。

- [ ] **Step 3: 实现**

3a. 原 4 路 Promise.all 扩为 6 路（尾部追加两路，其余不动）：

```ts
    const [supplier, auditLogs, evaluations, bidSuppliers, changeRecords, links] = await Promise.all([
      /* …原 supplier/auditLogs/evaluations/bidSuppliers 四路不动… */
      this.prisma.supplierChangeRecord.findMany({
        where: { supplierId },
        orderBy: { createdAt: 'asc' },
        select: { fieldName: true, fieldLabel: true, reason: true, createdAt: true },
      }),
      this.prisma.supplierCompanyLink.findMany({
        where: { supplierId },
        select: { id: true, companyId: true },
      }),
    ]);
    if (!supplier) throw new NotFoundException('供应商不存在');

    // 归属公司链审批审计（resourceType=supplier_company_link，resourceId=linkId——此前按
    // resourceId=supplierId 查询永远查不到，2026-12-10 补缺）+ 公司名联查
    const linkAudits = links.length
      ? await this.prisma.auditLog.findMany({
          where: { resourceType: 'supplier_company_link', resourceId: { in: links.map((l) => l.id) } },
          orderBy: { createdAt: 'asc' },
          select: { action: true, details: true, createdAt: true, user: { select: { displayName: true, role: true } } },
        })
      : [];
    const linkCompanyIds = new Set<string>([
      ...links.map((l) => l.companyId),
      ...linkAudits.map((l) => (l.details as any)?.companyId).filter((v): v is string => typeof v === 'string'),
    ]);
    const companyNameById = new Map(
      (linkCompanyIds.size
        ? await this.prisma.company.findMany({ where: { id: { in: [...linkCompanyIds] } }, select: { id: true, name: true } })
        : []
      ).map((c) => [c.id, c.name.trim()]),
    );
```

3b. #1 注册事件之后、#2 审核日志之前插变更提交事件：

```ts
    // #1.5 变更/转正提交（供应商侧动作，2026-12-10 补缺——此前只有审批结果，提交动作缺位）
    for (const c of changeRecords) {
      const isConvert = c.fieldName === 'convertToRegular';
      events.push({
        type: 'change_submitted',
        label: isConvert ? '提交转正申请' : '提交变更申请',
        detail: `${isConvert ? (c.fieldLabel || '企业资料') : (c.fieldLabel || c.fieldName)}${c.reason ? `（原因：${c.reason}）` : ''}`,
        at: c.createdAt.toISOString(),
      });
    }
```

3c. #2 审核日志循环之后插链审批事件：

```ts
    // #2.5 归属公司链审批（加入/退出公司的三级审批与治理动作）
    const linkLabelMap: Record<string, string> = {
      SUPPLIER_LINK_PASSED_STAFF: '加入公司初审通过',
      SUPPLIER_LINK_PASSED_LEADER: '加入公司复审通过',
      SUPPLIER_LINK_APPROVED: '加入公司审核通过',
      SUPPLIER_LINK_REJECTED: '加入公司被拒',
      SUPPLIER_LINK_LEAVE_PASSED_STAFF: '退出公司初审通过',
      SUPPLIER_LINK_LEAVE_PASSED_LEADER: '退出公司复审通过',
      SUPPLIER_LINK_LEAVE_APPROVED: '退出公司审核通过',
      SUPPLIER_LINK_LEAVE_REJECTED: '退出公司被拒',
      SUPPLIER_LINK_DISABLED: '公司归属停用',
      SUPPLIER_LINK_ENABLED: '公司归属恢复',
    };
    for (const log of linkAudits) {
      const label = linkLabelMap[log.action];
      if (!label) continue;
      const companyName = companyNameById.get((log.details as any)?.companyId) ?? '未知公司';
      let detail = `公司：${companyName}`;
      if ((log.details as any)?.reason) detail += `（${(log.details as any).reason}）`;
      events.push({ type: log.action, label, detail, at: log.createdAt.toISOString(), actor: actorOf(log.user) });
    }
```

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm --filter api test -- supplier.timeline`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/supplier/supplier.service.ts apps/api/src/supplier/supplier.timeline-actor.spec.ts apps/api/src/supplier/supplier.timeline-dedup.spec.ts
git commit -m "feat(supplier): 时间轴补变更/转正提交与归属公司链审批事件（2026-12-10）

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 3: 后端——邀请意向域 + 投标域全量行为事件

**Files:**
- Modify: `apps/api/src/supplier/supplier.service.ts`（getSupplierTimeline：bidSuppliers select 扩展、行为域查询块、事件装配；import 区）
- Test: `apps/api/src/supplier/supplier.timeline-actor.spec.ts`（追加用例）
- Test: `apps/api/src/supplier/supplier.timeline-dedup.spec.ts`（make() 补 mock）

**Interfaces:**
- Consumes: Task 1 `actorOf`；`formatAmountWithUnit`（`apps/api/src/bid/opening-amount-unit.util.ts` 已存在，签名 `(amount: string | null | undefined, unit: string | null | undefined) => string`）。
- Produces: 事件 type `rsvp_notified`/`rsvp_responded`/`rsvp_staff_marked`/`rsvp_auto_declined`/`bid_intent`/`bid_noshow`/`doc_download`/`bid_submitted`/`bid_quote`/`clarification_received`/`clarification_replied`/`objection_filed`/`objection_answered`/`bid_result_win`/`bid_result_rank`/`bid_result_invalid`/`award_letter_delivered`/`award_letter_signed`。

- [ ] **Step 1: 追加失败测试**

```ts
  it('邀请回执轨迹四态事件化（通知/自答/代回应带经办/超时弃权）', async () => {
    await make();
    (prisma.invitationRsvpLog.findMany as jest.Mock).mockResolvedValue([
      { action: 'NOTIFIED', actorType: 'SYSTEM', createdAt: new Date('2026-10-01T01:00:00Z'), rsvp: { title: 'XX项目采购邀请' } },
      { action: 'RESPONDED', actorType: 'SUPPLIER', toStatus: 'ACCEPTED', note: '可参加', createdAt: new Date('2026-10-02T01:00:00Z'), rsvp: { title: 'XX项目采购邀请' } },
      { action: 'STAFF_MARKED', actorType: 'STAFF', actorName: '李四', fromStatus: 'ACCEPTED', toStatus: 'DECLINED', reason: '电话确认档期冲突', createdAt: new Date('2026-10-03T01:00:00Z'), rsvp: { title: 'XX项目采购邀请' } },
      { action: 'AUTO_DECLINED', actorType: 'SYSTEM', createdAt: new Date('2026-10-04T01:00:00Z'), rsvp: { title: 'YY项目采购邀请' } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    expect(r.events.find(e => e.type === 'rsvp_notified')!.detail).toBe('XX项目采购邀请');
    const resp = r.events.find(e => e.type === 'rsvp_responded')!;
    expect(resp.label).toBe('回执：确认参加');
    expect(resp.detail).toContain('（备注：可参加）');
    expect(resp.actor).toBeUndefined();
    const marked = r.events.find(e => e.type === 'rsvp_staff_marked')!;
    expect(marked.detail).toContain('确认参加 → 无法参加');
    expect(marked.actor).toEqual({ name: '李四' });
    expect(r.events.find(e => e.type === 'rsvp_auto_declined')!.label).toBe('超时未回执');
  });

  it('意向确认与确认未投递事故', async () => {
    await make();
    (prisma.supplierBidIntent.findMany as jest.Mock).mockResolvedValue([
      { confirmedAt: new Date('2026-10-05T01:00:00Z'), project: { name: 'XX项目', projectCode: 'SWHI-TP-1' } },
    ]);
    (prisma.supplierBidNoShow.findMany as jest.Mock).mockResolvedValue([
      { track: 'RSVP', legacy: false, detectedAt: new Date('2026-10-20T01:00:00Z'), project: { name: 'XX项目', projectCode: 'SWHI-TP-1' } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    expect(r.events.find(e => e.type === 'bid_intent')!.label).toBe('确认参与意向');
    expect(r.events.find(e => e.type === 'bid_noshow')!.detail).toContain('回执确认');
  });

  it('投标域：获取文件/投递（万元单位直出）/报价轮（元）', async () => {
    await make();
    (prisma.bidSupplier.findMany as jest.Mock).mockResolvedValue([
      { id: 'bs1', submitStatus: '已提交', lastDownloadAt: new Date('2026-10-10T01:00:00Z'), createdAt: new Date('2026-10-08T01:00:00Z'), project: { name: 'XX项目', projectCode: 'SWHI-TP-1' } },
    ]);
    (prisma.supplierBidSubmission.findMany as jest.Mock).mockResolvedValue([
      { bidPrice: '153.95', envelopeVersion: 'dual-v3', serverSubmittedAt: new Date('2026-10-15T01:00:00Z'), submittedAt: null, project: { name: 'XX项目', projectCode: 'SWHI-TP-1' } },
    ]);
    (prisma.bidQuote.findMany as jest.Mock).mockResolvedValue([
      { quotePrice: { toString: () => '980000' }, submittedAt: new Date('2026-10-16T01:00:00Z'), round: { roundNo: 2, project: { name: 'XX项目', projectCode: 'SWHI-TP-1' } } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    expect(r.events.find(e => e.type === 'doc_download')!.label).toBe('获取采购文件');
    const sub = r.events.find(e => e.type === 'bid_submitted')!;
    expect(sub.detail).toContain('报价 153.95 万元');
    expect(r.events.find(e => e.type === 'bid_quote')!.label).toBe('第 2 轮报价');
  });

  it('评标结果三态：中标（带金额）/名次/废标（带原因）', async () => {
    await make();
    (prisma.bidEvaluationResult.findMany as jest.Mock).mockResolvedValue([
      { winner: true, rank: 1, disqualified: false, bidPrice: { toString: () => '1539500' }, totalScore: { toString: () => '92.5' }, generatedAt: new Date('2026-11-01T01:00:00Z'), project: { name: 'XX项目', projectCode: 'SWHI-TP-1' } },
      { winner: false, rank: 2, disqualified: false, bidPrice: null, totalScore: { toString: () => '88' }, generatedAt: new Date('2026-11-02T01:00:00Z'), project: { name: 'YY项目', projectCode: 'SWHI-TP-2' } },
      { winner: false, rank: 3, disqualified: true, disqualifiedReason: '资质不符', bidPrice: null, totalScore: { toString: () => '0' }, generatedAt: new Date('2026-11-03T01:00:00Z'), project: { name: 'ZZ项目', projectCode: 'SWHI-TP-3' } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    const win = r.events.find(e => e.type === 'bid_result_win')!;
    expect(win.label).toBe('中标');
    expect(win.detail).toContain('¥1539500');
    expect(r.events.find(e => e.type === 'bid_result_rank')!.label).toBe('评标结果：第 2 名');
    const inv = r.events.find(e => e.type === 'bid_result_invalid')!;
    expect(inv.detail).toContain('（资质不符）');
  });

  it('澄清两态/异议两态/通知书送达与签收', async () => {
    await make();
    (prisma.bidClarification.findMany as jest.Mock).mockResolvedValue([
      { question: '请说明质保期', status: '已回复', reply: '质保期两年', replyChannel: 'online', createdAt: new Date('2026-11-05T01:00:00Z'), updatedAt: new Date('2026-11-06T01:00:00Z'), project: { name: 'XX项目', projectCode: 'SWHI-TP-1' } },
    ]);
    (prisma.supplierObjection.findMany as jest.Mock).mockResolvedValue([
      { title: '对评标结果的异议', projectCode: 'SWHI-TP-1', createdAt: new Date('2026-11-10T01:00:00Z'), answeredAt: new Date('2026-11-12T01:00:00Z'), answeredByName: '李四' },
    ]);
    (prisma.awardLetterDelivery.findMany as jest.Mock).mockResolvedValue([
      { deliveredAt: new Date('2026-11-20T01:00:00Z'), signedAt: new Date('2026-11-21T01:00:00Z'), project: { name: 'XX项目', projectCode: 'SWHI-TP-1' } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    expect(r.events.find(e => e.type === 'clarification_received')!.label).toBe('收到澄清要求');
    expect(r.events.find(e => e.type === 'clarification_replied')!.detail).toContain('质保期两年');
    expect(r.events.find(e => e.type === 'objection_answered')!.actor).toEqual({ name: '李四' });
    expect(r.events.find(e => e.type === 'award_letter_signed')!.label).toBe('签收中标通知书');
  });
```

同时给 `supplier.timeline-dedup.spec.ts` 的 `make()` 补齐九个模型 mock：

```ts
      supplierBidIntent: { findMany: jest.fn().mockResolvedValue([]) },
      supplierBidSubmission: { findMany: jest.fn().mockResolvedValue([]) },
      bidQuote: { findMany: jest.fn().mockResolvedValue([]) },
      bidEvaluationResult: { findMany: jest.fn().mockResolvedValue([]) },
      awardLetterDelivery: { findMany: jest.fn().mockResolvedValue([]) },
      invitationRsvpLog: { findMany: jest.fn().mockResolvedValue([]) },
      bidClarification: { findMany: jest.fn().mockResolvedValue([]) },
      supplierObjection: { findMany: jest.fn().mockResolvedValue([]) },
      supplierBidNoShow: { findMany: jest.fn().mockResolvedValue([]) },
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter api test -- supplier.timeline`
Expected: FAIL——各新 type 事件缺失。

- [ ] **Step 3: 实现**

3a. import 区加金额单位工具：

```ts
import { formatAmountWithUnit } from '../bid/opening-amount-unit.util';
```

3b. 原 bidSuppliers 查询 select 扩展（加 id/lastDownloadAt）：

```ts
      this.prisma.bidSupplier.findMany({
        where: { supplierId },
        select: { id: true, project: { select: { name: true, projectCode: true } }, submitStatus: true, lastDownloadAt: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
      }),
```

3c. 在 Task 2 的公司名联查之后插行为域查询块：

```ts
    // 全量行为域（2026-12-10 用户裁定「供应商的所有行为都需记录」）：
    // 邀请回执轨迹 / 参与意向 / 投递 / 报价轮 / 澄清 / 异议 / 评标结果 / 中标通知书 / 未投递事故
    const [bidIntents, submissions, quotes, evalResults, awardLetters, rsvpLogs, clarifications, objections, noShows] = await Promise.all([
      this.prisma.supplierBidIntent.findMany({
        where: { supplierId },
        select: { confirmedAt: true, project: { select: { name: true, projectCode: true } } },
      }),
      this.prisma.supplierBidSubmission.findMany({
        where: { supplierId, status: 'submitted' },
        select: { bidPrice: true, envelopeVersion: true, serverSubmittedAt: true, submittedAt: true, project: { select: { name: true, projectCode: true } } },
      }),
      this.prisma.bidQuote.findMany({
        where: { bidSupplierId: { in: bidSuppliers.map((b) => b.id) } },
        select: { quotePrice: true, submittedAt: true, round: { select: { roundNo: true, project: { select: { name: true, projectCode: true } } } } },
      }),
      this.prisma.bidEvaluationResult.findMany({
        where: { supplierId },
        select: { winner: true, rank: true, totalScore: true, disqualified: true, disqualifiedReason: true, bidPrice: true, generatedAt: true, project: { select: { name: true, projectCode: true } } },
      }),
      this.prisma.awardLetterDelivery.findMany({
        where: { supplierId },
        select: { deliveredAt: true, signedAt: true, project: { select: { name: true, projectCode: true } } },
      }),
      this.prisma.invitationRsvpLog.findMany({
        where: { supplierId },
        orderBy: { createdAt: 'asc' },
        select: { action: true, actorName: true, fromStatus: true, toStatus: true, reason: true, note: true, createdAt: true, rsvp: { select: { title: true } } },
      }),
      this.prisma.bidClarification.findMany({
        where: { supplierId },
        select: { question: true, status: true, reply: true, replyChannel: true, createdAt: true, updatedAt: true, project: { select: { name: true, projectCode: true } } },
      }),
      this.prisma.supplierObjection.findMany({
        where: { supplierId },
        orderBy: { createdAt: 'asc' },
        select: { title: true, projectCode: true, createdAt: true, answeredAt: true, answeredByName: true },
      }),
      this.prisma.supplierBidNoShow.findMany({
        where: { supplierId },
        select: { track: true, detectedAt: true, legacy: true, project: { select: { name: true, projectCode: true } } },
      }),
    ]);
```

3d. 事件装配（放在 #2.5 链审批之后；`clip` 工具放在 actorOf 旁）：

```ts
    /** 长文本截断（澄清问句/答复进 detail 的展示截断） */
    const clip = (s: string | null | undefined, n = 40) => {
      const t = (s ?? '').trim();
      return t.length > n ? `${t.slice(0, n)}…` : t;
    };

    // #2.6 邀请与回执（InvitationRsvpLog 全轨迹：收到邀请/自答/代回应/超时弃权）
    const rsvpStatusCn = (s: string | null) => (s === 'ACCEPTED' ? '确认参加' : s === 'DECLINED' ? '无法参加' : '待回执');
    for (const l of rsvpLogs) {
      const title = l.rsvp?.title || '采购邀请';
      if (l.action === 'NOTIFIED') {
        events.push({ type: 'rsvp_notified', label: '收到采购邀请', detail: title, at: l.createdAt.toISOString() });
      } else if (l.action === 'RESPONDED') {
        events.push({ type: 'rsvp_responded', label: `回执：${rsvpStatusCn(l.toStatus ?? l.fromStatus)}`, detail: `${title}${l.note ? `（备注：${l.note}）` : ''}`, at: l.createdAt.toISOString() });
      } else if (l.action === 'STAFF_MARKED') {
        const changeTxt = l.fromStatus && l.toStatus && l.fromStatus !== l.toStatus ? `：${rsvpStatusCn(l.fromStatus)} → ${rsvpStatusCn(l.toStatus)}` : '';
        events.push({ type: 'rsvp_staff_marked', label: '代回应回执', detail: `${title}${changeTxt}${l.reason ? `（${l.reason}）` : ''}`, at: l.createdAt.toISOString(), actor: l.actorName ? { name: l.actorName } : undefined });
      } else if (l.action === 'AUTO_DECLINED') {
        events.push({ type: 'rsvp_auto_declined', label: '超时未回执', detail: `${title}（超时自动弃权）`, at: l.createdAt.toISOString() });
      }
    }
    // #2.7 参与意向与确认未投递事故（履约黑点）
    for (const bi of bidIntents) {
      events.push({ type: 'bid_intent', label: '确认参与意向', detail: `${bi.project.name}（${bi.project.projectCode}）`, at: bi.confirmedAt.toISOString() });
    }
    for (const ns of noShows) {
      events.push({ type: 'bid_noshow', label: '确认参与未投递', detail: `${ns.project.name}（${ns.project.projectCode}）· ${ns.track === 'INTENT' ? '公开意向' : '回执确认'}${ns.legacy ? ' · 存量标记' : ''}`, at: ns.detectedAt.toISOString() });
    }
```

3e. 原 #4 参与项目循环改造（加获取文件事件），其后追加分域事件装配：

```ts
    // #4 参与项目（投标/合作）+ 获取采购文件（lastDownloadAt=最近一次，近似口径）
    for (const bs of bidSuppliers) {
      const statusText = bs.submitStatus === '已提交' ? ' · 已投标' : bs.submitStatus !== '待提交' ? ` · ${bs.submitStatus}` : '';
      const detail = `${bs.project.name}（${bs.project.projectCode}）${statusText}`;
      events.push({ type: 'bid', label: '参与项目', detail, at: bs.createdAt.toISOString() });
      if (bs.lastDownloadAt) {
        events.push({ type: 'doc_download', label: '获取采购文件', detail: `${bs.project.name}（${bs.project.projectCode}）`, at: bs.lastDownloadAt.toISOString() });
      }
    }
    // #4.5 投递标书——唱标金额单位铁律：dual-v2/v3 投递报价以万元入库，经 formatAmountWithUnit
    //     自含单位直出（「153.95 万元」），旧轨自由文本原文直出，禁止裸数字
    for (const s of submissions) {
      const at = s.serverSubmittedAt ?? s.submittedAt;
      if (!at) continue;
      const unitHint = s.envelopeVersion === 'dual-v2' || s.envelopeVersion === 'dual-v3' ? '万元' : null;
      const price = formatAmountWithUnit(s.bidPrice, unitHint);
      events.push({ type: 'bid_submitted', label: '投递标书', detail: `${s.project.name}（${s.project.projectCode}）${price ? ` · 报价 ${price}` : ''}`, at: at.toISOString() });
    }
    // #4.6 多轮报价（BidQuote 单位=元）
    for (const q of quotes) {
      events.push({ type: 'bid_quote', label: `第 ${q.round.roundNo} 轮报价`, detail: `${q.round.project.name}（${q.round.project.projectCode}） · 报价 ¥${String(q.quotePrice)}`, at: q.submittedAt.toISOString() });
    }
    // #4.7 澄清（评委提问/供应商答复；答复时间取 updatedAt 近似——无专列，已知边界）
    for (const c of clarifications) {
      events.push({ type: 'clarification_received', label: '收到澄清要求', detail: `${c.project.name}（${c.project.projectCode}）：${clip(c.question)}`, at: c.createdAt.toISOString() });
      if (c.status !== '待回复' && (c.reply || c.replyChannel)) {
        events.push({ type: 'clarification_replied', label: '答复澄清', detail: `${c.project.name}（${c.project.projectCode}）${c.reply ? `：${clip(c.reply)}` : ''}`, at: c.updatedAt.toISOString() });
      }
    }
    // #4.8 异议（供应商提交/平台答复带经办）
    for (const o of objections) {
      events.push({ type: 'objection_filed', label: '提交异议', detail: `${o.title}${o.projectCode ? `（${o.projectCode}）` : ''}`, at: o.createdAt.toISOString() });
      if (o.answeredAt) {
        events.push({ type: 'objection_answered', label: '异议已答复', detail: o.title, at: o.answeredAt.toISOString(), actor: o.answeredByName ? { name: o.answeredByName } : undefined });
      }
    }
    // #4.9 评标结果三态（bidPrice/totalScore 单位=元；winner 为定标事实列）
    for (const r of evalResults) {
      const proj = `${r.project.name}（${r.project.projectCode}）`;
      if (r.disqualified) {
        events.push({ type: 'bid_result_invalid', label: '废标', detail: `${proj}${r.disqualifiedReason ? `（${r.disqualifiedReason}）` : ''}`, at: r.generatedAt.toISOString() });
      } else if (r.winner) {
        events.push({ type: 'bid_result_win', label: '中标', detail: `${proj}${r.bidPrice != null ? ` · 中标金额 ¥${String(r.bidPrice)}` : ''}`, at: r.generatedAt.toISOString() });
      } else {
        events.push({ type: 'bid_result_rank', label: `评标结果：第 ${r.rank} 名`, detail: `${proj} · 总分 ${String(r.totalScore)}`, at: r.generatedAt.toISOString() });
      }
    }
    // #4.10 中标通知书送达与签收
    for (const a of awardLetters) {
      if (a.deliveredAt) events.push({ type: 'award_letter_delivered', label: '中标通知书送达', detail: `${a.project.name}（${a.project.projectCode}）`, at: a.deliveredAt.toISOString() });
      if (a.signedAt) events.push({ type: 'award_letter_signed', label: '签收中标通知书', detail: `${a.project.name}（${a.project.projectCode}）`, at: a.signedAt.toISOString() });
    }
```

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm --filter api test -- supplier.timeline`
Expected: PASS。

- [ ] **Step 5: api tsc + lint**

Run: `pnpm --filter api exec tsc --noEmit && pnpm --filter api lint`
Expected: 无错误。

- [ ] **Step 6: Commit**

```bash
git add apps/api/src/supplier/supplier.service.ts apps/api/src/supplier/supplier.timeline-actor.spec.ts apps/api/src/supplier/supplier.timeline-dedup.spec.ts
git commit -m "feat(supplier): 时间轴补邀请回执/意向/投递/报价/澄清/异议/评标结果/通知书全量行为事件（2026-12-10 用户裁定）

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 4: 前端——actor 类型 + typeConfig 全量 + 审批人栏渲染

**Files:**
- Modify: `apps/web/src/lib/api/supplier.ts:505`（TimelineEvent 类型）
- Modify: `apps/web/src/components/supplier/timeline.tsx`（typeConfig、icon imports、actor 栏）

**Interfaces:**
- Consumes: Task 1-3 产出的后端事件契约（actor/新 type 全集）。

- [ ] **Step 1: 类型扩展（api/supplier.ts）**

```ts
export interface TimelineEvent { type: string; label: string; detail: string; at: string; grade?: string; actor?: { name: string; role?: string }; }
```

- [ ] **Step 2: timeline.tsx——imports 与 typeConfig**

2a. lucide 导入行替换为（新增 Building2, LogOut, Mail, Clock, Download, Upload, Coins, MessageSquare, Reply, Flag, Medal, Trophy, CheckCheck, AlertTriangle）：

```ts
import {
  Loader2, UserPlus, CheckCircle2, XCircle, RotateCcw, Ban, ShieldOff,
  RefreshCw, Send, Activity, FileEdit, Award, Briefcase, Package, FileText,
  ArrowRightLeft, Undo2, Building2, LogOut, Mail, Clock, Download, Upload,
  Coins, MessageSquare, Reply, Flag, Medal, Trophy, CheckCheck, AlertTriangle, User,
} from 'lucide-react';
import { ROLE_LABELS } from '@/lib/role-labels';
```

2b. `TypeConfig` 加 actorLabel：

```ts
type TypeConfig = { color: string; bg: string; icon: React.ComponentType<{ size?: number; className?: string; strokeWidth?: number }>; actorLabel?: string };
```

2c. typeConfig 现有条目补 actorLabel（审批流→审批人、治理→经办人、评价→评价人）：

```ts
  SUPPLIER_APPROVED:          { color: 'var(--success)', bg: 'var(--success)', icon: CheckCircle2, actorLabel: '审批人' },
  SUPPLIER_REVIEW_PASSED_STAFF:  { color: 'var(--accent)',  bg: 'var(--accent)',  icon: CheckCircle2, actorLabel: '审批人' },
  SUPPLIER_REVIEW_PASSED_LEADER: { color: 'var(--accent)',  bg: 'var(--accent)',  icon: CheckCircle2, actorLabel: '审批人' },
  SUPPLIER_REJECTED:          { color: 'var(--danger)',  bg: 'var(--danger)',  icon: XCircle, actorLabel: '审批人' },
  SUPPLIER_RETURNED:          { color: 'var(--warning)', bg: 'var(--warning)', icon: RotateCcw, actorLabel: '审批人' },
  SUPPLIER_DISABLED:          { color: 'oklch(0.55 0.05 70)',  bg: 'oklch(0.55 0.05 70)',  icon: Ban, actorLabel: '经办人' },
  SUPPLIER_BLACKLIST:         { color: 'var(--danger)',        bg: 'var(--danger)',        icon: ShieldOff, actorLabel: '经办人' },
  SUPPLIER_UNBLACKLIST:       { color: 'var(--success)',       bg: 'var(--success)',       icon: RefreshCw, actorLabel: '经办人' },
  SUPPLIER_RESTORED:          { color: 'var(--success)',       bg: 'var(--success)',       icon: RefreshCw, actorLabel: '经办人' },
  SUPPLIER_REACTIVATED:       { color: 'var(--success)',       bg: 'var(--success)',       icon: Activity, actorLabel: '经办人' },
  SUPPLIER_CHANGE_APPROVED:   { color: 'var(--success)', bg: 'var(--success)', icon: FileEdit, actorLabel: '审批人' },
  SUPPLIER_CHANGE_REJECTED:   { color: 'var(--danger)',  bg: 'var(--danger)',  icon: FileEdit, actorLabel: '审批人' },
  SUPPLIER_CONVERTED_REGULAR: { color: 'var(--success)', bg: 'var(--success)', icon: ArrowRightLeft, actorLabel: '审批人' },
  SUPPLIER_TAGS_UPDATED:      { color: 'var(--accent)',  bg: 'var(--accent)',  icon: FileEdit, actorLabel: '经办人' },
  SUPPLIER_TAGS_BACKFILL:     { color: 'var(--accent)',  bg: 'var(--accent)',  icon: FileEdit, actorLabel: '经办人' },
  evaluation:      { color: 'var(--accent)', bg: 'var(--accent)', icon: Award, actorLabel: '评价人' },
  SUPPLIER_EVALUATION_CREATED: { color: 'var(--accent)', bg: 'var(--accent)', icon: Award, actorLabel: '评价人' },
  SUPPLIER_EVALUATION_UPDATED: { color: 'var(--accent)', bg: 'var(--accent)', icon: Award, actorLabel: '评价人' },
```

（`SUPPLIER_WITHDRAWN`/`SUPPLIER_RESUBMITTED`/`register`/`bid` 不加 actorLabel——供应商自提交无 actor。）

2d. typeConfig 追加新类型块（`bid` 条目之后）：

```ts
  // ── 2026-12-10 全量行为时间轴（spec 2026-12-10-supplier-timeline-actor-design.md）──
  // 变更/转正提交（供应商自提交，无 actor）
  change_submitted: { color: 'var(--accent)', bg: 'var(--accent)', icon: FileEdit },
  // 归属公司链审批
  SUPPLIER_LINK_PASSED_STAFF:      { color: 'var(--accent)',  bg: 'var(--accent)',  icon: Building2, actorLabel: '审批人' },
  SUPPLIER_LINK_PASSED_LEADER:     { color: 'var(--accent)',  bg: 'var(--accent)',  icon: Building2, actorLabel: '审批人' },
  SUPPLIER_LINK_APPROVED:          { color: 'var(--success)', bg: 'var(--success)', icon: Building2, actorLabel: '审批人' },
  SUPPLIER_LINK_REJECTED:          { color: 'var(--danger)',  bg: 'var(--danger)',  icon: Building2, actorLabel: '审批人' },
  SUPPLIER_LINK_LEAVE_PASSED_STAFF:  { color: 'var(--accent)',  bg: 'var(--accent)',  icon: LogOut, actorLabel: '审批人' },
  SUPPLIER_LINK_LEAVE_PASSED_LEADER: { color: 'var(--accent)',  bg: 'var(--accent)',  icon: LogOut, actorLabel: '审批人' },
  SUPPLIER_LINK_LEAVE_APPROVED:      { color: 'var(--success)', bg: 'var(--success)', icon: LogOut, actorLabel: '审批人' },
  SUPPLIER_LINK_LEAVE_REJECTED:      { color: 'var(--danger)',  bg: 'var(--danger)',  icon: LogOut, actorLabel: '审批人' },
  SUPPLIER_LINK_DISABLED:          { color: 'oklch(0.55 0.05 70)', bg: 'oklch(0.55 0.05 70)', icon: Ban, actorLabel: '经办人' },
  SUPPLIER_LINK_ENABLED:           { color: 'var(--success)', bg: 'var(--success)', icon: RefreshCw, actorLabel: '经办人' },
  // 邀请与意向
  rsvp_notified:      { color: 'var(--accent)',  bg: 'var(--accent)',  icon: Mail },
  rsvp_responded:     { color: 'var(--accent)',  bg: 'var(--accent)',  icon: Send },
  rsvp_staff_marked:  { color: 'var(--warning)', bg: 'var(--warning)', icon: User, actorLabel: '经办人' },
  rsvp_auto_declined: { color: 'var(--muted-foreground)', bg: 'var(--muted-foreground)', icon: Clock },
  bid_intent:         { color: 'var(--accent)',  bg: 'var(--accent)',  icon: Send },
  bid_noshow:         { color: 'var(--danger)',  bg: 'var(--danger)',  icon: AlertTriangle },
  // 投标域
  doc_download:           { color: 'var(--accent)',  bg: 'var(--accent)',  icon: Download },
  bid_submitted:          { color: 'oklch(0.5 0.12 220)', bg: 'oklch(0.5 0.12 220)', icon: Upload },
  bid_quote:              { color: 'oklch(0.5 0.12 220)', bg: 'oklch(0.5 0.12 220)', icon: Coins },
  clarification_received: { color: 'var(--accent)',  bg: 'var(--accent)',  icon: MessageSquare },
  clarification_replied:  { color: 'var(--success)', bg: 'var(--success)', icon: Reply },
  objection_filed:        { color: 'var(--warning)', bg: 'var(--warning)', icon: Flag },
  objection_answered:     { color: 'var(--success)', bg: 'var(--success)', icon: CheckCircle2, actorLabel: '经办人' },
  bid_result_win:         { color: 'var(--success)', bg: 'var(--success)', icon: Trophy },
  bid_result_rank:        { color: 'var(--accent)',  bg: 'var(--accent)',  icon: Medal },
  bid_result_invalid:     { color: 'var(--danger)',  bg: 'var(--danger)',  icon: XCircle },
  award_letter_delivered: { color: 'var(--accent)',  bg: 'var(--accent)',  icon: Send },
  award_letter_signed:    { color: 'var(--success)', bg: 'var(--success)', icon: CheckCheck },
```

- [ ] **Step 3: actor 栏渲染（事件行内，label/grade/时间行与 detail 行之间）**

```tsx
                    <div className="flex items-baseline gap-2">
                      {/* …原 label/grade/时间行不动… */}
                    </div>
                    {event.actor && (
                      <div className="mt-0.5 flex items-center gap-1.5">
                        <span className="text-[11px] font-semibold text-[var(--foreground)]/85">
                          {cfg.actorLabel ?? '经办人'} {event.actor.name}
                        </span>
                        {event.actor.role && (ROLE_LABELS as Record<string, string>)[event.actor.role] && (
                          <span className="rounded-full px-1.5 py-px text-[10px] font-bold"
                            style={{ color: 'var(--accent)', background: 'color-mix(in oklch, var(--accent) 9%, transparent)' }}>
                            {(ROLE_LABELS as Record<string, string>)[event.actor.role]}
                          </span>
                        )}
                      </div>
                    )}
                    <p className="mt-0.5 text-xs text-[var(--muted-foreground)] leading-relaxed">{event.detail}</p>
```

- [ ] **Step 4: 验证**

Run: `pnpm --filter web exec tsc --noEmit && pnpm --filter api exec tsc --noEmit`
Expected: 无错误。
Run: `pnpm --filter api test -- supplier.timeline`
Expected: PASS。

**视觉核验（用户手动）**：:3005 → 供应商详情 → 画像与动态——确认①审批事件出现「审批人 张三 · 领导」栏；②撤回/变更提交/转正提交/归属公司审批事件出现；③邀请回执/投递/报价/结果/通知书事件出现。**勿自动化重登验证（单设备登录会踢用户会话）**——dev 已在跑时由用户浏览器核验即可。

- [ ] **Step 5: 收尾闸 + Commit**

Run: `pnpm verify`（CI 本地镜像全闸，收尾必跑）
Expected: 全绿。

```bash
git add apps/web/src/lib/api/supplier.ts apps/web/src/components/supplier/timeline.tsx
git commit -m "feat(web): 供应商时间轴渲染审批人结构化栏与全量行为事件类型（2026-12-10 用户裁定）

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Self-Review 结论

- **Spec 覆盖**：spec §3.1→Task 1/2、§3.2/3.3→Task 3、§3.4→Task 1（评价迁移）、§4 契约→Task 1/4、§5.3 写点→Task 1（3g）、§6 前端→Task 4、§8 测试→Task 1-3 用例全覆盖。已知边界（撤回无时间戳、lastDownloadAt 近似、澄清 updatedAt 近似）在代码注释留痕。
- **占位符**：无 TBD/TODO；所有代码块完整可执行。
- **类型一致性**：`actor?: { name: string; role?: string }` 前后端一致；事件 type 键在 Task 3 Produces 与 Task 4 typeConfig 逐一对应（`bid_result_win/rank/invalid` 等全匹配）。
