# 大屏 :3010 真实数据接入与页面优化 — 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 大屏 page.html 里所有写死的演示数字全部换成 `/api/bigscreen/overview`（新增公开聚合端点）的真实数据；两处无数据面板换主题（采购类型→采购部门分布、合同履约→开评标动态）；删假组织选择器；接口失败降级不假造。

**Architecture:** 后端新模块 `apps/api/src/bigscreen/`（`@Public()` 聚合端点，注入 Prisma + Supplier/Expert 服务复用现有口径）；前端 `apps/bigscreen/public/bigscreen-data.js`（ESM 模块：纯函数 + DOM 渲染，浏览器经 `<script type="module">` 自执行，node:test 直接 import 纯函数）；page.html 只改 markup 与删除被接管的内联 JS。

**Tech Stack:** NestJS 11 + Prisma（后端）；静态 HTML + 原生 JS/ESM（前端）；jest（api 单测）、node:test（bigscreen 纯函数）。

**Spec:** `docs/superpowers/specs/2026-12-18-bigscreen-real-data-design.md`

## Global Constraints

- **口径 canon（不新立）**：项目数/阶段=PMI 在办（status=ACTIVE）；金额/方式/部门/结果/最近成交=台账轮次（`isRecycled:false`，同列表回收站排除）；节资=AWARDED 且 budget>0、award>0、budget≥award（同 `ProcurementsService.getStats`）；供应商/专家=复用现有 `getBigscreenStats()`。
- **术语基线（2026-12-11）**：界面文案全中文；标签走共享包单源（`PMI_STAGE_LABEL`/`STAGE_LABEL`/`ANNOUNCEMENT_TYPE_LABELS`）；不出现「投标文件」；BidProject 叫「投标项目」；单位「轮次」不是「个」。
- **新路由必须显式 `@Public()`**（RolesGuard 默认拒绝）；`@ApiOperation` 摘要中文（守卫 `api-operation-summary.spec.ts`）。
- **公开端点数据最小化**：只回聚合/公示级字段；无 PII、无手机号、无公司拆分明细、无内部主键。
- **并行会话**：`git add` 只带自己明确改动的文件路径；提交后核 `git show --stat HEAD`。
- **验证禁挤号**：不重登用户在看着的账号；本任务全程无登录（大屏公开）。
- **错误处理**：page.html 侧用「连接中断」徽章降级，不用接口原始报错拼提示（copy-lint S2）。

---

### Task 1: 后端聚合端点 BigscreenModule

**Files:**
- Create: `apps/api/src/bigscreen/bigscreen.service.ts`
- Create: `apps/api/src/bigscreen/bigscreen.controller.ts`
- Create: `apps/api/src/bigscreen/bigscreen.module.ts`
- Modify: `apps/api/src/app.module.ts`（imports 加 `BigscreenModule`）
- Test: `apps/api/src/bigscreen/bigscreen.service.spec.ts`

**Interfaces:**
- Consumes: `SupplierService.getBigscreenStats()` → `{total, approved, pending}`；`ExpertAdminService.getBigscreenStats()` → `{total, availability:{available, availableRate, …}}`（两者经 `SupplierModule`/`ExpertModule` 的 exports 注入，路径 `../supplier/supplier.service` / `../expert/expert-admin.service`）。
- Produces: `GET /api/bigscreen/overview` 响应形状（Task 2/3 消费）：

```jsonc
{
  kpi: {
    rounds:   { total, awarded, pending, cancelled, budgetTotal, awardTotal },  // 金额一律元（整数）
    savings:  { amount, ratePct },        // 节资率一位小数
    pmi:      { active, archived, terminated },
    announcements: { total, published },
    bids:     { total, inProgress, aborted },
    supplier: { total, approved, pending },
    expert:   { total, available, availableRate },
  },
  monthly:       [{ month: 'YYYY-MM', budget, award }],   // 有数月份升序，取末 12
  methods:       [{ name, count, budget, award }],          // 全量按 count 降序（前端截断）
  departments:   [{ name, count, award }],                 // 全量按 count 降序（前端截断）
  resultStatus:  [{ key, label, count }],                  // 非零；FAILED_REVIEW/FILE_REVISION_REQUIRED/INVALID_RESPONSE 合并为「未成交」
  stages:        { total, items: [{ key, label, count }] },// PMI 在办非零项，label 取 PMI_STAGE_LABEL
  bids:          [{ name, stageLabel, openDate }],          // 进行中的（SUBMIT/OPENING/EVALUATING），openTime 升序
  announcements: [{ title, publishDate, typeLabel }],      // PUBLISHED 降序前 8
  awardedRecent: [{ date, supplierName, amount }],         // AWARDED 按采购日期降序前 8（过滤无名/零额）
}
```

- [ ] **Step 1: 写失败的单测**

`apps/api/src/bigscreen/bigscreen.service.spec.ts` 全量内容：

```ts
import { BigscreenService } from './bigscreen.service';

/** 轮次行（字段与服务 select 一致的最小形状） */
const round = (over: Record<string, any> = {}) => ({
  // 本地时区安全日期（getMonth 分桶不随 CI 的 TZ=UTC 漂移）
  procurementDate: new Date(2026, 10, 13, 10, 0, 0),
  budgetAmount: 1_000_000,
  awardAmount: 900_000,
  resultStatus: 'AWARDED',
  procurementMethod: '谈判采购',
  awardedSupplierName: '四川星海数创科技有限公司',
  department: { name: '数字信息化院' },
  ...over,
});

const makeService = (rounds: any[] = [], opts: { pmItems?: any[]; pmiGroups?: any[]; annGroups?: any[]; annRows?: any[]; bidGroups?: any[]; bidRows?: any[] } = {}) => {
  const prisma = {
    procurementRound: { findMany: jest.fn().mockResolvedValue(rounds) },
    projectManagementItem: {
      findMany: jest.fn().mockResolvedValue(opts.pmItems ?? []),
      groupBy: jest.fn().mockResolvedValue(opts.pmiGroups ?? []),
    },
    announcement: {
      groupBy: jest.fn().mockResolvedValue(opts.annGroups ?? []),
      findMany: jest.fn().mockResolvedValue(opts.annRows ?? []),
    },
    bidProject: {
      groupBy: jest.fn().mockResolvedValue(opts.bidGroups ?? []),
      findMany: jest.fn().mockResolvedValue(opts.bidRows ?? []),
    },
  };
  const supplierService = { getBigscreenStats: jest.fn().mockResolvedValue({ total: 502, approved: 501, pending: 5 }) };
  const expertAdminService = {
    getBigscreenStats: jest.fn().mockResolvedValue({ total: 180, availability: { available: 175, availableRate: 97.2 } }),
  };
  return {
    prisma,
    supplierService,
    expertAdminService,
    service: new BigscreenService(prisma as any, supplierService as any, expertAdminService as any),
  };
};

describe('BigscreenService.getOverview', () => {
  it('空库返回全 0、不抛错', async () => {
    const { service } = makeService();
    const o = await service.getOverview();
    expect(o.kpi.rounds).toEqual({ total: 0, awarded: 0, pending: 0, cancelled: 0, budgetTotal: 0, awardTotal: 0 });
    expect(o.kpi.savings).toEqual({ amount: 0, ratePct: 0 });
    expect(o.monthly).toEqual([]);
    expect(o.methods).toEqual([]);
    expect(o.departments).toEqual([]);
    expect(o.resultStatus).toEqual([]);
    expect(o.stages).toEqual({ total: 0, items: [] });
    expect(o.bids).toEqual([]);
    expect(o.awardedRecent).toEqual([]);
    expect(o.kpi.supplier).toEqual({ total: 502, approved: 501, pending: 5 });
    expect(o.kpi.expert).toEqual({ total: 180, available: 175, availableRate: 97.2 });
  });

  it('台账查询排除回收站（isRecycled:false）', async () => {
    const { prisma, service } = makeService();
    await service.getOverview();
    expect(prisma.procurementRound.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { isRecycled: false } }));
  });

  it('节资收口口径：超预算中标、缺额、非 AWARDED 不计', async () => {
    const { service } = makeService([
      round({ budgetAmount: 1_000_000, awardAmount: 900_000 }),                     // 计入 10 万
      round({ budgetAmount: 800_000, awardAmount: 900_000, procurementDate: new Date(2026, 9, 1) }), // 超预算不计
      round({ budgetAmount: 1_000_000, awardAmount: null }),                       // 缺成交额不计
      round({ budgetAmount: 500_000, awardAmount: 400_000, resultStatus: 'PENDING' }), // 非 AWARDED 不计
    ]);
    const o = await service.getOverview();
    expect(o.kpi.savings).toEqual({ amount: 100_000, ratePct: 10 });
  });

  it('月度分桶按本地年月升序、只取末 12 个月', async () => {
    const mk = (y: number, m: number) => round({ procurementDate: new Date(y, m - 1, 10, 8, 0, 0) });
    const rounds = Array.from({ length: 13 }, (_, i) => mk(2025, 3 + i)); // 2025-03..2026-03 共 13 个月
    const { service } = makeService(rounds);
    const o = await service.getOverview();
    expect(o.monthly).toHaveLength(12);
    expect(o.monthly[0].month).toBe('2025-04');
    expect(o.monthly[11].month).toBe('2026-03');
    expect(o.monthly[0]).toEqual({ month: '2025-04', budget: 1_000_000, award: 900_000 });
  });

  it('方式与部门分布按数量降序、空名归「未填」/「未归属部门」', async () => {
    const { service } = makeService([
      round({ procurementMethod: '谈判采购' }),
      round({ procurementMethod: '谈判采购', procurementDate: new Date(2026, 9, 1) }),
      round({ procurementMethod: '', procurementDate: new Date(2026, 8, 1), department: null }),
    ]);
    const o = await service.getOverview();
    expect(o.methods[0]).toEqual({ name: '谈判采购', count: 2, budget: 2_000_000, award: 1_800_000 });
    expect(o.methods[1].name).toBe('未填');
    expect(o.departments[0].name).toBe('数字信息化院');
    expect(o.departments[0]).toEqual({ name: '数字信息化院', count: 2, award: 1_800_000 });
    expect(o.departments[1].name).toBe('未归属部门');
  });

  it('结果状态只回非零、异常三态合并「未成交」', async () => {
    const { service } = makeService([
      round({ resultStatus: 'AWARDED' }),
      round({ resultStatus: 'AWARDED', procurementDate: new Date(2026, 9, 1) }),
      round({ resultStatus: 'PENDING', procurementDate: new Date(2026, 8, 1) }),
      round({ resultStatus: 'CANCELLED', procurementDate: new Date(2026, 7, 1) }),
      round({ resultStatus: 'FAILED_REVIEW', procurementDate: new Date(2026, 6, 1) }),
      round({ resultStatus: 'INVALID_RESPONSE', procurementDate: new Date(2026, 5, 1) }),
    ]);
    const o = await service.getOverview();
    expect(o.resultStatus).toEqual([
      { key: 'AWARDED', label: '已成交', count: 2 },
      { key: 'PENDING', label: '待处理', count: 1 },
      { key: 'CANCELLED', label: '已取消', count: 1 },
      { key: 'ABNORMAL', label: '未成交', count: 2 },
    ]);
    expect(o.kpi.rounds).toMatchObject({ total: 6, awarded: 2, pending: 1, cancelled: 1 });
  });

  it('最近成交过滤无名/零额行、按日期倒序前 8', async () => {
    const rounds = Array.from({ length: 10 }, (_, i) =>
      round({ procurementDate: new Date(2026, 10, 1 + i, 9, 0, 0) }),
    );
    rounds.push(round({ awardedSupplierName: '', procurementDate: new Date(2026, 10, 20) })); // 无名剔除
    rounds.push(round({ awardAmount: 0, procurementDate: new Date(2026, 10, 21) }));           // 零额剔除
    rounds.reverse(); // findMany 按日期 desc 返回
    const { service } = makeService(rounds);
    const o = await service.getOverview();
    expect(o.awardedRecent).toHaveLength(8);
    expect(o.awardedRecent[0].date).toBe('2026-11-11'); // desc 首条
    expect(o.awardedRecent[0]).toEqual({
      date: '2026-11-11',
      supplierName: '四川星海数创科技有限公司',
      amount: 900_000,
    });
  });

  it('PMI 阶段分布只算在办、标签走共享包 canon', async () => {
    const { service } = makeService([], {
      pmItems: [{ currentStage: 'TENDER_DOCUMENT' }, { currentStage: 'TENDER_DOCUMENT' }, { currentStage: 'EXPERT_SELECTION' }],
      pmiGroups: [
        { status: 'ACTIVE', _count: 3 },
        { status: 'TERMINATED', _count: 5 },
      ],
    });
    const o = await service.getOverview();
    expect(o.stages).toEqual({
      total: 3,
      items: [
        { key: 'TENDER_DOCUMENT', label: '采购文件', count: 2 },
        { key: 'EXPERT_SELECTION', label: '专家抽取', count: 1 },
      ],
    });
    expect(o.kpi.pmi).toEqual({ active: 3, archived: 0, terminated: 5 });
  });

  it('公告计数与最新已发布映射类型标签', async () => {
    const { service } = makeService([], {
      annGroups: [
        { status: 'PUBLISHED', _count: 9 },
        { status: 'HIDDEN', _count: 3 },
      ],
      annRows: [{ title: '公开招标公告 — 便携式钻机采购', publishDate: new Date(2026, 11, 7, 9, 0, 0), type: 'BID_NOTICE' }],
    });
    const o = await service.getOverview();
    expect(o.kpi.announcements).toEqual({ total: 12, published: 9 });
    expect(o.announcements[0]).toEqual({
      title: '公开招标公告 — 便携式钻机采购',
      publishDate: '2026-12-07',
      typeLabel: '采购公告',
    });
  });

  it('投标项目进行中判定与阶段标签', async () => {
    const { service } = makeService([], {
      bidGroups: [
        { stage: 'SUBMIT', _count: 3 },
        { stage: 'OPENING', _count: 1 },
        { stage: 'ABORTED', _count: 6 },
      ],
      bidRows: [{ name: '便携式钻机采购', stage: 'SUBMIT', openTime: new Date(2026, 11, 31, 9, 0, 0) }],
    });
    const o = await service.getOverview();
    expect(o.kpi.bids).toEqual({ total: 10, inProgress: 4, aborted: 6 });
    expect(o.bids[0]).toEqual({ name: '便携式钻机采购', stageLabel: '加密投递', openDate: '2026-12-31' });
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd apps/api && pnpm exec jest src/bigscreen/bigscreen.service.spec.ts`
Expected: FAIL（`Cannot find module './bigscreen.service'`）

- [ ] **Step 3: 实现服务**

`apps/api/src/bigscreen/bigscreen.service.ts` 全量内容：

```ts
import { Injectable } from '@nestjs/common';
import { ResultStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SupplierService } from '../supplier/supplier.service';
import { ExpertAdminService } from '../expert/expert-admin.service';
import { ANNOUNCEMENT_TYPE_LABELS, PMI_STAGE_LABEL, STAGE_LABEL } from '@water-erp/shared';

/** PMI 采购流程九阶段 canon 顺序（大屏九格与进度桥同源；标签取 PMI_STAGE_LABEL） */
const PMI_STAGE_ORDER = [
  'PROCUREMENT_DEMAND',
  'INITIATION',
  'TENDER_DOCUMENT',
  'SUPPLIER_INVITATION',
  'PUBLIC_ANNOUNCEMENT',
  'EXPERT_SELECTION',
  'BID_EVALUATION',
  'AWARD_DECISION',
  'CONTRACT',
] as const;

/** 投标项目「进行中」阶段（开评标动态面板；ABORTED=已流标单独计数） */
const IN_PROGRESS_BID_STAGES = ['SUBMIT', 'OPENING', 'EVALUATING'] as const;

/** 台账结果状态 → 大屏中文标签（与 procurements.service 的 STAGE 同口径；异常三态前端并「未成交」） */
const RESULT_STATUS_LABEL: Record<string, string> = {
  AWARDED: '已成交',
  PENDING: '待处理',
  CANCELLED: '已取消',
};

@Injectable()
export class BigscreenService {
  constructor(
    private prisma: PrismaService,
    private supplierService: SupplierService,
    private expertAdminService: ExpertAdminService,
  ) {}

  async getOverview() {
    // 台账轮次单次拉全量在内存分桶（百级行数量级）——月度/方式/部门/结果/节资/最近成交
    // 共用同一快照，面板间数字必然互洽；口径=列表回收站排除（isRecycled:false）
    const rounds = await this.prisma.procurementRound.findMany({
      where: { isRecycled: false },
      select: {
        procurementDate: true,
        budgetAmount: true,
        awardAmount: true,
        resultStatus: true,
        procurementMethod: true,
        awardedSupplierName: true,
        department: { select: { name: true } },
      },
      orderBy: { procurementDate: 'desc' },
    });

    const num = (v: unknown) => Number(v ?? 0);
    const monthKey = (d: Date | null) =>
      d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` : null;

    // ── 节资收口口径（同 ProcurementsService.getStats）：仅 AWARDED 且
    //    budget>0、award>0、budget≥award 计差值；节资率分母=参与轮预算合计 ──
    let savingsAmount = 0;
    let savingsBudget = 0;
    const statusMap = new Map<string, number>();
    const monthMap = new Map<string, { month: string; budget: number; award: number }>();
    const methodMap = new Map<string, { name: string; count: number; budget: number; award: number }>();
    const deptMap = new Map<string, { name: string; count: number; award: number }>();
    let budgetTotal = 0;
    let awardTotal = 0;

    for (const r of rounds) {
      statusMap.set(r.resultStatus, (statusMap.get(r.resultStatus) ?? 0) + 1);
      const b = num(r.budgetAmount);
      const a = num(r.awardAmount);
      budgetTotal += b;
      awardTotal += a;

      if (r.resultStatus === ResultStatus.AWARDED && b > 0 && a > 0 && b >= a) {
        savingsAmount += b - a;
        savingsBudget += b;
      }

      const mk = monthKey(r.procurementDate);
      if (mk) {
        const bucket = monthMap.get(mk) ?? { month: mk, budget: 0, award: 0 };
        bucket.budget += b;
        bucket.award += a;
        monthMap.set(mk, bucket);
      }

      const mKey = r.procurementMethod || '未填';
      const m = methodMap.get(mKey) ?? { name: mKey, count: 0, budget: 0, award: 0 };
      m.count += 1;
      m.budget += b;
      m.award += a;
      methodMap.set(mKey, m);

      const dKey = r.department?.name || '未归属部门';
      const d = deptMap.get(dKey) ?? { name: dKey, count: 0, award: 0 };
      d.count += 1;
      d.award += a;
      deptMap.set(dKey, d);
    }

    const savingsRatePct =
      savingsBudget > 0 ? Math.round((savingsAmount / savingsBudget) * 1000) / 10 : 0;

    const monthly = [...monthMap.values()].sort((x, y) => x.month.localeCompare(y.month)).slice(-12);
    const methods = [...methodMap.values()].sort((x, y) => y.count - x.count);
    const departments = [...deptMap.values()].sort((x, y) => y.count - x.count);

    // 结果状态：非零返回；异常三态（FAILED_REVIEW/FILE_REVISION_REQUIRED/INVALID_RESPONSE）合并「未成交」
    let abnormalCount = 0;
    for (const [status, count] of statusMap) {
      if (!(status in RESULT_STATUS_LABEL)) abnormalCount += count;
    }
    const resultStatus: { key: string; label: string; count: number }[] = [];
    const pushStatus = (key: string, label: string) => {
      const count = statusMap.get(key) ?? 0;
      if (count > 0) resultStatus.push({ key, label, count });
    };
    pushStatus(ResultStatus.AWARDED, RESULT_STATUS_LABEL.AWARDED);
    pushStatus(ResultStatus.PENDING, RESULT_STATUS_LABEL.PENDING);
    pushStatus(ResultStatus.CANCELLED, RESULT_STATUS_LABEL.CANCELLED);
    if (abnormalCount > 0) resultStatus.push({ key: 'ABNORMAL', label: '未成交', count: abnormalCount });

    // 最近成交：findMany 已按 procurementDate 倒序，无名/零额行剔除，取前 8
    const awardedRecent = rounds
      .filter((r) => r.resultStatus === ResultStatus.AWARDED && r.awardedSupplierName && num(r.awardAmount) > 0)
      .slice(0, 8)
      .map((r) => ({
        date: r.procurementDate ? r.procurementDate.toISOString().slice(0, 10) : '',
        supplierName: r.awardedSupplierName ?? '',
        amount: num(r.awardAmount),
      }));

    // ── PMI：在办阶段分布 + 状态计数（回收站不算） ──
    const [pmItems, pmiGroups] = await Promise.all([
      this.prisma.projectManagementItem.findMany({
        where: { status: 'ACTIVE' },
        select: { currentStage: true },
      }),
      this.prisma.projectManagementItem.groupBy({
        by: ['status'],
        where: { status: { not: 'RECYCLED' } },
        _count: true,
      }),
    ]);
    const pmiCount = (s: string) => pmiGroups.find((g) => g.status === s)?._count ?? 0;
    const stageMap = new Map<string, number>();
    for (const p of pmItems) stageMap.set(p.currentStage, (stageMap.get(p.currentStage) ?? 0) + 1);
    const stages = {
      total: pmItems.length,
      items: PMI_STAGE_ORDER
        .map((key) => ({ key, label: PMI_STAGE_LABEL[key], count: stageMap.get(key) ?? 0 }))
        .filter((s) => s.count > 0),
    };

    // ── 公告：计数 + 最新已发布 8 条 ──
    const [annGroups, annRows] = await Promise.all([
      this.prisma.announcement.groupBy({ by: ['status'], _count: true }),
      this.prisma.announcement.findMany({
        where: { status: 'PUBLISHED' },
        select: { title: true, publishDate: true, type: true },
        orderBy: { publishDate: 'desc' },
        take: 8,
      }),
    ]);
    const announcements = annRows.map((a) => ({
      title: a.title,
      publishDate: a.publishDate ? a.publishDate.toISOString().slice(0, 10) : '',
      typeLabel: ANNOUNCEMENT_TYPE_LABELS[a.type] ?? '公告',
    }));

    // ── 投标项目：分组计数 + 进行中清单 ──
    const [bidGroups, bidRows] = await Promise.all([
      this.prisma.bidProject.groupBy({ by: ['stage'], _count: true }),
      this.prisma.bidProject.findMany({
        where: { stage: { in: [...IN_PROGRESS_BID_STAGES] } },
        select: { name: true, stage: true, openTime: true },
        orderBy: { openTime: 'asc' },
      }),
    ]);
    const bidCountOf = (keys: string[]) =>
      bidGroups.filter((g) => keys.includes(g.stage)).reduce((s, g) => s + g._count, 0);
    const bidTotal = bidGroups.reduce((s, g) => s + g._count, 0);
    const bidInProgress = bidCountOf([...IN_PROGRESS_BID_STAGES]);
    const bids = bidRows.map((b) => ({
      name: b.name,
      stageLabel: STAGE_LABEL[b.stage] ?? b.stage,
      openDate: b.openTime ? b.openTime.toISOString().slice(0, 10) : null,
    }));

    // ── 供应商 / 专家：复用现有公开口径（单源） ──
    const [supplier, expert] = await Promise.all([
      this.supplierService.getBigscreenStats(),
      this.expertAdminService.getBigscreenStats(),
    ]);

    return {
      kpi: {
        rounds: {
          total: rounds.length,
          awarded: statusMap.get(ResultStatus.AWARDED) ?? 0,
          pending: statusMap.get(ResultStatus.PENDING) ?? 0,
          cancelled: statusMap.get(ResultStatus.CANCELLED) ?? 0,
          budgetTotal,
          awardTotal,
        },
        savings: { amount: savingsAmount, ratePct: savingsRatePct },
        pmi: { active: pmiCount('ACTIVE'), archived: pmiCount('ARCHIVED'), terminated: pmiCount('TERMINATED') },
        announcements: {
          total: annGroups.reduce((s, g) => s + g._count, 0),
          published: annGroups.find((g) => g.status === 'PUBLISHED')?._count ?? 0,
        },
        bids: { total: bidTotal, inProgress: bidInProgress, aborted: bidCountOf(['ABORTED']) },
        supplier: { total: supplier.total, approved: supplier.approved, pending: supplier.pending },
        expert: {
          total: expert.total,
          available: expert.availability.available,
          availableRate: expert.availability.availableRate,
        },
      },
      monthly,
      methods,
      departments,
      resultStatus,
      stages,
      bids,
      announcements,
      awardedRecent,
    };
  }
}
```

`apps/api/src/bigscreen/bigscreen.controller.ts`：

```ts
import { Controller, Get } from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../common/decorators/public.decorator';
import { BigscreenService } from './bigscreen.service';

@ApiTags('大屏')
@ApiCookieAuth('token')
@Controller('bigscreen')
export class BigscreenController {
  constructor(private readonly bigscreenService: BigscreenService) {}

  @Public()
  @Get('overview')
  @ApiOperation({ summary: '大屏总览聚合（公开；仅聚合与公示级字段，无个人敏感信息）' })
  getOverview() {
    return this.bigscreenService.getOverview();
  }
}
```

`apps/api/src/bigscreen/bigscreen.module.ts`：

```ts
import { Module } from '@nestjs/common';
import { SupplierModule } from '../supplier/supplier.module';
import { ExpertModule } from '../expert/expert.module';
import { BigscreenController } from './bigscreen.controller';
import { BigscreenService } from './bigscreen.service';

/** 大屏公开聚合（:3010）——供应商/专家计数经两家模块复用现有服务（口径单源，不重写） */
@Module({
  imports: [SupplierModule, ExpertModule],
  controllers: [BigscreenController],
  providers: [BigscreenService],
})
export class BigscreenModule {}
```

`apps/api/src/app.module.ts`：imports 区（`ProcurementsModule` 那组附近）加一行 `BigscreenModule,`，顶部 `import { BigscreenModule } from './bigscreen/bigscreen.module';`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd apps/api && pnpm exec jest src/bigscreen/bigscreen.service.spec.ts`
Expected: PASS（10 用例全绿）

- [ ] **Step 5: 冒烟——真实库上端点返回真实数字**

Run: `sleep 15 && curl -s http://127.0.0.1:4001/api/bigscreen/overview | head -c 1200`（dev API `start:dev --watch` 自动重编译；如 15 秒未就绪再等）
Expected: 200；`kpi.rounds.total=167`、`awarded=154`、`savings.ratePct≈15.1`、`stages.total=7`、`bids.total=10`、`monthly` 首条 `2026-02`；再经 :3010 转发核对：`curl -s http://127.0.0.1:3010/api/bigscreen/overview | head -c 300`

- [ ] **Step 6: 提交**

```bash
git add apps/api/src/bigscreen/ apps/api/src/app.module.ts
git commit -m "feat(bigscreen): 大屏公开聚合端点 /api/bigscreen/overview（台账/PMI/公告/投标项目单快照，节资同 getStats 收口口径）"
git show --stat HEAD   # 核对只含上述文件
```

---

### Task 2: 前端纯函数模块（数据 → 可渲染结构）

**Files:**
- Create: `apps/bigscreen/public/bigscreen-data.js`（本任务先写**纯函数区**；DOM 区 Task 3 追加）
- Test: `apps/bigscreen/src/lib/bigscreen-data.test.ts`

**Interfaces:**
- Consumes: Task 1 的响应形状。
- Produces（`export`，Task 3 与测试共用）：
  - 常量：`PMI_STAGE_ORDER: string[]`、`METHOD_COLORS: string[]`（6 色板）、`ZONE_COLORS: string[]`（5 色板）
  - `formatYi(v): string`（元→亿两位小数字符串）、`formatWan(v): string`（元→万整数）、`moneyText(v): string`（元→「X.XX亿/X.X万/X元」）
  - `niceAxisMax(maxV): number`（向上取整到 1/2/2.5/5×10ⁿ）
  - `catmullRomPath(pts, tension=0.4): string`（与原静态页 `cr()` 同算法的平滑曲线 d）
  - `trendGeometry(monthly): null | {n, xs: number[], nice, ptsB, ptsG, pathB, pathG, labels: string[]}`（布局常量 X0=34/X1=403/Y0=124/画高 112；`labels` 为 `month.slice(2)` 形如 `26-02`）
  - `donutSegments(items): {dash, rest, offset, pct}[]`（r=38 环形分段，与原 zone-ring 同结构）
  - `groupTopNPlusOther(items, topN): items`（降序取前 N，其余合并「其他」并汇总 budget/award）
  - `stageBridgePct(stageItems): number`（九阶段加权位置百分一位小数）
  - `momTrend(monthly): null | {dir: 'up'|'down'|'flat', pct}`（末月成交对上一月环比）
  - `kpiCards(o): {value, decimals, main, sub}[]`（顶部 8 卡主值+副行文案）
  - `aiTerminalLines(o): {tag, cls, html}[]`（规则化五行，全 0/算不出的行整行省略）
  - `tickerItems(o): {dot, html}[]`（跑马灯素材：成交 4 + 投标项目 2 + 公告 4）

- [ ] **Step 1: 写失败的纯函数测试**

`apps/bigscreen/src/lib/bigscreen-data.test.ts` 全量内容（node:test，同 `api-forward.test.ts` 模式）：

```ts
import test from "node:test";
import assert from "node:assert/strict";
// public/ 静态资源是普通 JS（allowJs 解析、无类型声明）——与 api-forward.test.ts 的 .ts import 同一处理
import {
  PMI_STAGE_ORDER,
  formatYi,
  formatWan,
  moneyText,
  niceAxisMax,
  catmullRomPath,
  trendGeometry,
  donutSegments,
  groupTopNPlusOther,
  stageBridgePct,
  momTrend,
  kpiCards,
  aiTerminalLines,
  tickerItems,
} from "../../public/bigscreen-data.js";

const kpi = (over: Record<string, any> = {}) => ({
  rounds: { total: 167, awarded: 154, pending: 8, cancelled: 5, budgetTotal: 197_271_840, awardTotal: 156_995_453 },
  savings: { amount: 27_971_389, ratePct: 15.1 },
  pmi: { active: 7, archived: 0, terminated: 5 },
  announcements: { total: 13, published: 9 },
  bids: { total: 10, inProgress: 4, aborted: 6 },
  supplier: { total: 502, approved: 501, pending: 5 },
  expert: { total: 180, available: 175, availableRate: 97.2 },
  ...over,
});

const overview = (over: Record<string, any> = {}) => ({
  kpi: kpi(),
  monthly: [
    { month: "2026-02", budget: 3_428_730, award: 3_213_148 },
    { month: "2026-03", budget: 18_045_194, award: 16_553_110 },
  ],
  methods: [
    { name: "谈判采购", count: 59, budget: 1, award: 1 },
    { name: "竞价采购", count: 32, budget: 1, award: 1 },
    { name: "邀请招标", count: 23, budget: 1, award: 1 },
    { name: "询比采购", count: 21, budget: 1, award: 1 },
    { name: "直接采购", count: 12, budget: 1, award: 1 },
    { name: "续约", count: 17, budget: 1, award: 1 },
    { name: "直接委托", count: 2, budget: 1, award: 1 },
  ],
  departments: [
    { name: "数字信息化院", count: 26, award: 53_155_664 },
    { name: "工程设计院", count: 25, award: 19_272_980 },
  ],
  resultStatus: [
    { key: "AWARDED", label: "已成交", count: 154 },
    { key: "PENDING", label: "待处理", count: 8 },
    { key: "CANCELLED", label: "已取消", count: 5 },
  ],
  stages: {
    total: 7,
    items: [
      { key: "TENDER_DOCUMENT", label: "采购文件", count: 5 },
      { key: "SUPPLIER_INVITATION", label: "供应商邀请", count: 1 },
      { key: "EXPERT_SELECTION", label: "专家抽取", count: 1 },
    ],
  },
  bids: [{ name: "便携式钻机采购", stageLabel: "加密投递", openDate: "2026-12-31" }],
  announcements: [{ title: "公开招标公告 — 便携式钻机采购", publishDate: "2026-12-07", typeLabel: "采购公告" }],
  awardedRecent: [{ date: "2026-11-13", supplierName: "四川星海数创科技有限公司", amount: 9_580_000 }],
  ...over,
});

test("formatYi / formatWan / moneyText", () => {
  assert.equal(formatYi(197_271_840), "1.97");
  assert.equal(formatYi(0), "0.00");
  assert.equal(formatWan(197_271_840), "19727");
  assert.equal(moneyText(9_580_000), "958万");
  assert.equal(moneyText(96_600), "9.7万");
  assert.equal(moneyText(156_995_453), "1.57亿");
  assert.equal(moneyText(0), "0元");
});

test("niceAxisMax：向上取整到 1/2/2.5/5×10ⁿ", () => {
  assert.equal(niceAxisMax(45_655_685), 50_000_000);
  assert.equal(niceAxisMax(2_001), 2500);
  assert.equal(niceAxisMax(1_000), 1000);
  assert.equal(niceAxisMax(0), 1);
});

test("catmullRomPath 输出以 M 开头、点数守恒", () => {
  const d = catmullRomPath([[34, 36], [68, 42], [101, 56]]);
  assert.ok(d.startsWith("M34,36"));
  assert.equal(d.split("C").length, 3); // n-1 段
  assert.equal(catmullRomPath([[10, 10]]), "");
});

test("trendGeometry：单点居中、多等分、月份标签", () => {
  const one = trendGeometry([{ month: "2026-02", budget: 100, award: 50 }]);
  assert.equal(one.n, 1);
  assert.equal(one.xs[0], 218.5);
  assert.deepEqual(one.labels, ["26-02"]);

  const g = trendGeometry(overview().monthly);
  assert.equal(g.n, 2);
  assert.equal(g.xs[0], 34);
  assert.equal(g.xs[1], 403);
  assert.equal(g.nice, 20_000_000); // max 1804.5万 → 2000 万
  // 预算线在成交线上方（值大 → y 小）
  assert.ok(g.ptsB[0][1] < g.ptsG[0][1]);
  assert.ok(g.pathB.startsWith("M34,"));

  assert.equal(trendGeometry([]), null);
});

test("donutSegments：合计=环长、offset 累进", () => {
  const C = 2 * Math.PI * 38;
  const segs = donutSegments([
    { name: "已成交", count: 154 },
    { name: "待处理", count: 8 },
    { name: "已取消", count: 5 },
  ]);
  assert.equal(segs.length, 3);
  assert.equal(segs[0].offset, "0.0");
  const dashes = segs.reduce((s, x) => s + parseFloat(x.dash), 0);
  assert.ok(Math.abs(dashes - C) < 0.2);
  // 各段起点接续上一段终点
  assert.ok(Math.abs(parseFloat(segs[1].offset) + parseFloat(segs[0].dash) + C) < 0.2);
  // 全 0 兜底不除零
  assert.equal(donutSegments([{ name: "x", count: 0 }]).length, 1);
});

test("groupTopNPlusOther：截断合并、≤N+1 直通", () => {
  const items = overview().methods; // 7 组
  const g6 = groupTopNPlusOther(items, 5);
  assert.equal(g6.length, 6);
  assert.equal(g6[5].name, "其他");
  assert.equal(g6[5].count, 17 + 2);
  assert.ok(g6[5].budget >= 2);
  // 4 组 topN=4 → 直通 4 行（不加「其他」）
  const four = groupTopNPlusOther(items.slice(0, 4), 4);
  assert.equal(four.length, 4);
  assert.ok(four.every((x) => x.name !== "其他"));
});

test("stageBridgePct：九阶段加权位置", () => {
  const pct = stageBridgePct([
    { key: "TENDER_DOCUMENT", count: 5 }, // 第 3 阶段
    { key: "SUPPLIER_INVITATION", count: 1 }, // 第 4
    { key: "EXPERT_SELECTION", count: 1 }, // 第 6
  ]);
  // (3*5 + 4*1 + 6*1) / (7*9) = 25/63 = 39.7%
  assert.equal(pct, 39.7);
  assert.equal(stageBridgePct([]), 0);
});

test("momTrend：环比方向与兜底", () => {
  assert.deepEqual(momTrend([{ month: "a", award: 100 }, { month: "b", award: 50 }]), { dir: "down", pct: 50 });
  assert.deepEqual(momTrend([{ month: "a", award: 100 }, { month: "b", award: 150 }]), { dir: "up", pct: 50 });
  assert.deepEqual(momTrend([{ month: "a", award: 100 }, { month: "b", award: 100 }]), { dir: "flat", pct: 0 });
  assert.equal(momTrend([{ month: "a", award: 100 }]), null);
  assert.equal(momTrend([{ month: "a", award: 0 }, { month: "b", award: 5 }]), null);
});

test("kpiCards：主值格式与副行文案", () => {
  const cards = kpiCards(overview());
  assert.equal(cards.length, 8);
  assert.deepEqual(cards[0], { value: 1.9727184, decimals: 2, main: "1.97", sub: "共 167 轮次" });
  assert.equal(cards[1].main, "1.57");
  assert.equal(cards[2].main, "15.1");
  assert.equal(cards[2].sub, "节约 ¥0.28亿");
  assert.equal(cards[3].main, "502");
  assert.equal(cards[4].sub, "可用率 97.2%");
  assert.equal(cards[5].main, "0");
  assert.equal(cards[5].sub, "另有已终止 5 个");
  assert.equal(cards[6].sub, "开评标进行中 4 个");
  assert.equal(cards[7].sub, "已发布 9 条");
});

test("aiTerminalLines：实时/数据必有，异常/建议全 0 省略，趋势不足两月省略", () => {
  const lines = aiTerminalLines(overview());
  const tags = lines.map((l) => l.tag);
  assert.deepEqual(tags, ["实时", "异常", "趋势", "建议", "数据"]);
  assert.ok(lines[0].html.includes("167"));
  assert.ok(lines[0].html.includes("1.57"));
  assert.ok(lines[1].html.includes("8"));
  assert.ok(lines[4].html.includes("10"));

  const quiet = aiTerminalLines(
    overview({
      kpi: kpi({
        rounds: { total: 0, awarded: 0, pending: 0, cancelled: 0, budgetTotal: 0, awardTotal: 0 },
        savings: { amount: 0, ratePct: 0 },
        pmi: { active: 0, archived: 0, terminated: 0 },
        announcements: { total: 0, published: 0 },
        bids: { total: 0, inProgress: 0, aborted: 0 },
        supplier: { total: 0, approved: 0, pending: 0 },
        expert: { total: 0, available: 0, availableRate: 0 },
      }),
      monthly: [],
      announcements: [],
    }),
  );
  assert.deepEqual(
    quiet.map((l) => l.tag),
    ["实时", "数据"], // 异常/趋势/建议全 0 → 整行不显示
  );
  assert.ok(quiet[0].html.includes("系统运行正常"));
});

test("tickerItems：成交 4 + 投标项目 2 + 公告 4，HTML 转义生效", () => {
  const items = tickerItems(
    overview({
      awardedRecent: [
        { date: "2026-11-13", supplierName: "甲<b>公司", amount: 9_580_000 },
        { date: "2026-11-10", supplierName: "乙公司", amount: 94_000 },
      ],
      bids: [{ name: "便携式钻机采购", stageLabel: "加密投递", openDate: "2026-12-31" }],
      announcements: [{ title: "公告<svg>", publishDate: "2026-12-07", typeLabel: "采购公告" }],
    }),
  );
  assert.ok(items.length >= 3);
  assert.ok(items.some((x) => x.dot === "success" && x.html.includes("甲&lt;b&gt;公司")));
  assert.ok(items.some((x) => x.dot === "958万"));
  assert.ok(items.some((x) => x.html.includes("12-31")));
  assert.ok(items.some((x) => x.dot === "info" && x.html.includes("公告&lt;svg&gt;")));
  // 空数据不炸
  assert.deepEqual(tickerItems(overview({ awardedRecent: [], bids: [], announcements: [] })), []);
});

test("PMI_STAGE_ORDER 九阶段 canon", () => {
  assert.equal(PMI_STAGE_ORDER.length, 9);
  assert.equal(PMI_STAGE_ORDER[0], "PROCUREMENT_DEMAND");
  assert.equal(PMI_STAGE_ORDER[8], "CONTRACT");
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd apps/bigscreen && npm test`
Expected: FAIL（`Cannot find module '../../public/bigscreen-data.js'`）

- [ ] **Step 3: 实现纯函数区**

`apps/bigscreen/public/bigscreen-data.js` 文件头 + 纯函数区（DOM 区 Task 3 追加）。全量内容：

```js
/* 大屏真实数据模块（:3010）
 * <script type="module"> 加载后浏览器自执行（底部 mount 守卫）；
 * 纯函数同时被 src/lib/bigscreen-data.test.ts 直接 import（node:test）。
 * 数据形状：GET /api/bigscreen/overview（bigscreen.service 同源）。金额一律元。 */

// ═══ 常量 ═══

/** PMI 采购流程九阶段 canon 顺序（标签键与 @water-erp/shared PMI_STAGE_LABEL 同源） */
export const PMI_STAGE_ORDER = [
  'PROCUREMENT_DEMAND',
  'INITIATION',
  'TENDER_DOCUMENT',
  'SUPPLIER_INVITATION',
  'PUBLIC_ANNOUNCEMENT',
  'EXPERT_SELECTION',
  'BID_EVALUATION',
  'AWARD_DECISION',
  'CONTRACT',
];

/** 方式分布横条色板（沿用原静态页六色） */
export const METHOD_COLORS = ['#38bdf8', '#22d3ee', '#34d399', '#facc15', '#fb923c', '#a78bfa'];
/** 部门/结果环形图色板（沿用原静态页五色） */
export const ZONE_COLORS = ['#38bdf8', '#fbbf24', '#a78bfa', '#34d399', '#f472b6'];

// ═══ 格式化（元 → 屏幕） ═══

/** 元 → 亿（两位小数字符串），如 197271840 → '1.97' */
export const formatYi = (v) => (Number(v || 0) / 1e8).toFixed(2);
/** 元 → 万（整数串），如 197271840 → '19727' */
export const formatWan = (v) => String(Math.round(Number(v || 0) / 1e4));
/** 元 → 自适应单位文字：≥1亿 'X.XX亿'；≥1万 'X万'（非整万一位小数）；否则 'X元' */
export function moneyText(v) {
  const n = Number(v || 0);
  if (n >= 1e8) return (n / 1e8).toFixed(2) + '亿';
  if (n >= 1e4) return (n % 1e4 === 0 ? (n / 1e4).toFixed(0) : (n / 1e4).toFixed(1)) + '万';
  return Math.round(n) + '元';
}

// ═══ 数值轴 ═══

/** 向上取整到 1/2/2.5/5×10ⁿ 的「整」刻度上限 */
export function niceAxisMax(maxV) {
  if (!(maxV > 0)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(maxV)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= maxV) return m * p;
  return 10 * p;
}

// ═══ 平滑曲线（Catmull-Rom → 三次贝塞尔；与原静态页 cr() 同算法） ═══

export function catmullRomPath(pts, tension = 0.4) {
  const n = pts.length;
  if (n < 2) return '';
  const cp = (i) => pts[Math.max(0, Math.min(n - 1, i))];
  let d = 'M' + pts[0][0] + ',' + pts[0][1];
  for (let i = 0; i < n - 1; i++) {
    const p0 = cp(i - 1), p1 = cp(i), p2 = cp(i + 1), p3 = cp(i + 2);
    d += ' C'
      + ' ' + (p1[0] + ((p2[0] - p0[0]) * tension) / 2).toFixed(1) + ' ' + (p1[1] + ((p2[1] - p0[1]) * tension) / 2).toFixed(1)
      + ' ' + (p2[0] - ((p3[0] - p1[0]) * tension) / 2).toFixed(1) + ' ' + (p2[1] - ((p3[1] - p1[1]) * tension) / 2).toFixed(1)
      + ' ' + p2[0].toFixed(1) + ' ' + p2[1].toFixed(1);
  }
  return d;
}

// ═══ 趋势图几何（svg viewBox 414×148；绘图区 x 34..403、y 12..124，画高 112） ═══

export function trendGeometry(monthly) {
  const arr = monthly || [];
  const X0 = 34, X1 = 403, Y0 = 124, PLOT_H = 112;
  const n = arr.length;
  if (!n) return null;
  const xs = n === 1 ? [(X0 + X1) / 2] : Array.from({ length: n }, (_, i) => X0 + (i * (X1 - X0)) / (n - 1));
  const maxV = Math.max(...arr.map((m) => Math.max(Number(m.budget) || 0, Number(m.award) || 0)), 0);
  const nice = niceAxisMax(maxV);
  const yOf = (v) => Y0 - ((Number(v) || 0) / nice) * PLOT_H;
  const ptsB = xs.map((x, i) => [x, yOf(arr[i].budget)]);
  const ptsG = xs.map((x, i) => [x, yOf(arr[i].award)]);
  return {
    n, xs, nice, yOf,
    ptsB, ptsG,
    pathB: catmullRomPath(ptsB),
    pathG: catmullRomPath(ptsG),
    labels: arr.map((m) => String(m.month || '').slice(2)), // '2026-02' → '26-02'
  };
}

// ═══ 环形图分段（r=38；与原 zone-ring 的 dasharray/offset 同构） ═══

export function donutSegments(items) {
  const C = 2 * Math.PI * 38;
  const total = (items || []).reduce((s, i) => s + (i.count || 0), 0) || 1;
  let acc = 0;
  return (items || []).map((it) => {
    const frac = (it.count || 0) / total;
    const seg = {
      dash: (frac * C).toFixed(1),
      rest: (C - frac * C).toFixed(1),
      offset: (-acc * C).toFixed(1),
      pct: Math.round(frac * 100),
    };
    acc += frac;
    return seg;
  });
}

// ═══ 分组截断：Top N + 其他 ═══

export function groupTopNPlusOther(items, topN) {
  const sorted = [...(items || [])].sort((a, b) => (b.count || 0) - (a.count || 0));
  if (sorted.length <= topN + 1) return sorted;
  const top = sorted.slice(0, topN);
  const rest = sorted.slice(topN);
  const other = { name: '其他', count: rest.reduce((s, i) => s + (i.count || 0), 0) };
  for (const k of ['budget', 'award']) other[k] = rest.reduce((s, i) => s + (i[k] || 0), 0);
  return [...top, other];
}

// ═══ 阶段进度桥（九阶段加权位置） ═══

export function stageBridgePct(stageItems) {
  const arr = stageItems || [];
  const total = arr.reduce((s, i) => s + (i.count || 0), 0);
  if (!total) return 0;
  const wsum = arr.reduce((s, i) => {
    const idx = PMI_STAGE_ORDER.indexOf(i.key);
    return s + (idx >= 0 ? (idx + 1) * (i.count || 0) : 0);
  }, 0);
  return Math.round((wsum / (total * 9)) * 1000) / 10;
}

// ═══ 环比（末月成交对上一月） ═══

export function momTrend(monthly) {
  const arr = monthly || [];
  if (arr.length < 2) return null;
  const cur = Number(arr[arr.length - 1].award) || 0;
  const prev = Number(arr[arr.length - 2].award) || 0;
  if (!(prev > 0)) return null;
  const pct = Math.round(((cur - prev) / prev) * 1000) / 10;
  return { dir: pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat', pct: Math.abs(pct) };
}

// ═══ HTML 组装辅助 ═══

const escHtml = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ═══ 顶部 KPI 八卡（顺序与 page.html .kpi-row 一致） ═══

export function kpiCards(o) {
  const k = o.kpi;
  return [
    { value: k.rounds.budgetTotal / 1e8, decimals: 2, main: formatYi(k.rounds.budgetTotal), sub: `共 ${k.rounds.total} 轮次` },
    { value: k.rounds.awardTotal / 1e8, decimals: 2, main: formatYi(k.rounds.awardTotal), sub: `已成交 ${k.rounds.awarded} 轮次` },
    { value: k.savings.ratePct, decimals: 1, main: String(k.savings.ratePct), sub: `节约 ¥${formatYi(k.savings.amount)}亿` },
    { value: k.supplier.total, decimals: 0, main: String(k.supplier.total), sub: `已入库 ${k.supplier.approved} 家` },
    { value: k.expert.total, decimals: 0, main: String(k.expert.total), sub: `可用率 ${k.expert.availableRate}%` },
    { value: k.pmi.archived, decimals: 0, main: String(k.pmi.archived), sub: `另有已终止 ${k.pmi.terminated} 个` },
    { value: k.pmi.active, decimals: 0, main: String(k.pmi.active), sub: `开评标进行中 ${k.bids.inProgress} 个` },
    { value: k.announcements.total, decimals: 0, main: String(k.announcements.total), sub: `已发布 ${k.announcements.published} 条` },
  ];
}

// ═══ AI 终端五行（全 0/算不出的行整行省略） ═══

export function aiTerminalLines(o) {
  const k = o.kpi;
  const num = (cls, v) => `<span class="ai-num ${cls}">${escHtml(v)}</span>`;
  const lines = [];

  // 实时：系统+台账汇总
  lines.push({
    tag: '实时',
    cls: 'tag-live',
    html:
      `系统运行正常 · 台账 ${num('info', k.rounds.total)} 轮次（已成交 ${num('up', k.rounds.awarded)} · 待处理 ${num('warn', k.rounds.pending)}）`
      + ` · 成交总额 ${num('up', '¥' + formatYi(k.rounds.awardTotal) + '亿')} · 节资率 ${num('up', k.savings.ratePct + '%')}`
      + ` · 供应商 ${num('info', k.supplier.total)} 家（已入库 ${num('up', k.supplier.approved)}）`
      + ` · 专家 ${num('info', k.expert.total)} 人（可用率 ${num('up', k.expert.availableRate + '%')}）`,
  });

  // 异常：真实待办（全 0 → 不显示）
  const abnormal = [];
  if (k.rounds.pending > 0) abnormal.push(`待处理轮次 ${num('down', k.rounds.pending)} 项`);
  if (k.supplier.pending > 0) abnormal.push(`待审供应商 ${num('warn', k.supplier.pending)} 家`);
  if (k.bids.aborted > 0) abnormal.push(`流标投标项目 ${num('down', k.bids.aborted)} 个`);
  if (abnormal.length) {
    lines.push({ tag: '异常', cls: 'tag-alert', html: abnormal.join(' · ') });
  }

  // 趋势：真实环比（不足两月或持平 → 不显示）
  const mom = momTrend(o.monthly);
  if (mom && mom.dir !== 'flat') {
    lines.push({
      tag: '趋势',
      cls: 'tag-trend',
      html:
        `本月成交额环比 ${num(mom.dir === 'up' ? 'up' : 'down', (mom.dir === 'up' ? '↑' : '↓') + mom.pct + '%')}`
        + ` · 近 12 个月成交总额 ${num('up', '¥' + formatYi(k.rounds.awardTotal) + '亿')}`
        + ` · 节资率 ${num('up', k.savings.ratePct + '%')}（节约 ${num('up', '¥' + formatYi(k.savings.amount) + '亿')}）`,
    });
  }

  // 建议：真实待办规则化（无待办 → 不显示）
  const advice = [];
  if (k.rounds.pending > 0) advice.push(`催办 ${num('down', k.rounds.pending)} 项待处理轮次`);
  if (k.supplier.pending > 0) advice.push(`审核 ${num('info', k.supplier.pending)} 家待审供应商`);
  if (advice.length) {
    lines.push({ tag: '建议', cls: 'tag-action', html: advice.join(' · ') });
  }

  // 数据：开评标状态 + 最新公告
  const latestAnn = (o.announcements || [])[0];
  lines.push({
    tag: '数据',
    cls: 'tag-info',
    html:
      `投标项目 ${num('info', k.bids.total)} 个（进行中 ${num('up', k.bids.inProgress)} · 已流标 ${num('down', k.bids.aborted)}）`
      + ` · 在办采购项目 ${num('info', k.pmi.active)} 个`
      + (latestAnn ? ` · 最新公告 ${num('info', String(latestAnn.publishDate).slice(5).replace('-', '/'))}` : ''),
  });

  return lines;
}

// ═══ 跑马灯素材（最近成交 4 + 进行中投标项目 2 + 最新公告 4） ═══

export function tickerItems(o) {
  const items = [];
  for (const a of (o.awardedRecent || []).slice(0, 4)) {
    items.push({
      dot: 'success',
      html: `<b>成交</b> ${escHtml(a.supplierName)} · ${String(a.date).slice(5).replace('-', '/')} · ${escHtml(moneyText(a.amount))}`,
    });
  }
  for (const b of (o.bids || []).slice(0, 2)) {
    const open = b.openDate ? ` · ${String(b.openDate).slice(5).replace('-', '/')} 开标` : '';
    items.push({ dot: 'live', html: `<b>${escHtml(b.name)}</b> · ${escHtml(b.stageLabel)}${escHtml(open)}` });
  }
  for (const a of (o.announcements || []).slice(0, 4)) {
    items.push({
      dot: 'info',
      html: `<b>${escHtml(a.typeLabel)}</b> · ${escHtml(a.title)} · ${String(a.publishDate).slice(5).replace('-', '/')}`,
    });
  }
  return items;
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd apps/bigscreen && npm test`
Expected: PASS（13 用例全绿；node:test 直接 import .js——Node ≥22 模块语法探测按 ESM 解析，无副作用执行：纯函数区无 DOM 代码）

- [ ] **Step 5: 提交**

```bash
git add apps/bigscreen/public/bigscreen-data.js apps/bigscreen/src/lib/bigscreen-data.test.ts
git commit -m "feat(bigscreen): 大屏数据模块纯函数区——几何/分组/格式化/AI 终端与跑马灯组装（node:test 覆盖）"
git show --stat HEAD
```

---

### Task 3: page.html 接入（markup 改造 + DOM 渲染接管）

**Files:**
- Modify: `apps/bigscreen/src/app/page.html`（8 处 markup + 6 段内联 JS 删除/替换 + 1 处 CSS 增补 + module 引入）
- Modify: `apps/bigscreen/public/bigscreen-data.js`（追加 DOM 渲染区）

**Interfaces:**
- Consumes: Task 2 的全部导出；Task 1 响应形状。
- Produces: 浏览器端 `window.BigscreenData`（调试用；module 自执行不依赖全局）。

内联 JS 删除/保留清单（执行时逐段核对）：
1. **删**：行 1239-1240（`const ease=…` + `.count` 循环——data-to 假值源头；ease 在其余内联代码无引用，删前 grep `ease` 复核）。
2. **删**：行 1253-1263（`selectOrg` + document click 收起）。
3. **删**：行 1264-1373（趋势图 PATH DATA/粒子/dropLines/diffBars/tooltip/barRise 样式注入——barRise keyframes 无消费方，是死代码；模块接管）。
4. **删**：行 1375-1412（donutSync + procBars 假预算轮播——模块接管）。
5. **删**：行 1439-1459（zone-ctr count-up + zone tags hover——模块接管）。
6. **保留**：行 1414-1436（stage 循环高亮——按渲染后 DOM 的位置实时算，数据驱动天然成立）。
7. **删**：行 1792-1982（合同面板 IIFE 整段——开评标动态由模块实现）。
8. **保留**：supplier/expert 两个 IIFE（已真实）、AI 角视频链、ticker 悬停暂停（track 元素不变、innerHTML 替换不影响监听）、地图视频轮播、KPI flash、entrance。

- [ ] **Step 1: markup 改造（8 处）**

① KPI 行（行 852-859）：八张卡的 `.count` span 去 `data-to`/`data-int`、初值 0；`.up` 副行清空（保留 style）。示例（第一张卡，其余七张同法）：

```html
<!-- 前 -->
<div class="kpi"><div class="ico">◉</div><div class="name">总预算</div><div class="val">￥<span class="count" data-to="2.38">0</span> <small>亿</small></div><div class="up" style="color:#7dd3fc">17个采购项目</div></div>
<!-- 后 -->
<div class="kpi"><div class="ico">◉</div><div class="name">总预算</div><div class="val">￥<span class="count">0</span> <small>亿</small></div><div class="up" style="color:#7dd3fc"></div></div>
```

② 选择器（行 837-846）：`.selector-wrap` 整块替换为静态标签（删除 dropdown 与 onclick）：

```html
<div class="top-actions">
  <span class="selector">集团总部</span>
</div>
```

③ 趋势 svg（行 864-952）：保留 `<defs>…</defs>`（行 865-875 原样），defs 结束后到 `</svg>` 之间全部替换为：

```html
        <g id="trendDyn"></g>
```

④ 方式分布（行 956-975）：六条 `.proc-bar` 行替换为容器，脚注加 id：

```html
<div id="procBarsHost" style="display:flex;flex-direction:column;gap:6px"></div>
<div class="proc-foot" id="procFoot">总计 … 轮次</div>
```

`.proc-budget-box` 三块原样保留（`procBudgetVal`/`procContractVal`/`procBudgetGlow` 的 id 不动）。

⑤ 「采购类型」→「采购部门分布」（行 978）：panel-title 文本改；`.zone-donut svg` 清空内容；`.zone-ctr b` 初值 0；`.zone-list` 清空（保留容器）。改后结构：

```html
<section id="notice" class="panel"><div class="panel-title">采购部门分布</div><div class="chart" style="display:flex;align-items:center;gap:8px;padding:0 8px 0 2px">
    <div class="zone-donut" style="width:110px;height:110px;flex-shrink:0;position:relative">
      <div class="zone-sweep" style="inset:-6px"></div>
      <svg viewBox="0 0 110 110"></svg>
      <div class="zone-ctr" style="inset:33px"><div><b style="font-size:18px">0</b></div></div>
    </div>
    <div class="zone-list" style="gap:12px;flex:1;min-width:0"></div>
  </div></section>
```

⑥ 「项目分配」→「采购结果分布」（行 993-1006）：同⑤（title 改文本，svg/legend 清空）。

⑦ 合同履约 → 开评标动态（行 1127-1151）：title 改「开评标动态」、unit 保留 id coTitle；`coCols`/`coBar`/`coDetail` 三个容器保留 id、innerHTML 清空：

```html
<section id="contract" class="panel"><div class="panel-title">开评标动态 <span class="unit" id="coTitle">（0 个投标项目）</span></div>
    <div class="co-ripple"></div><div class="co-ripple" style="animation-delay:1s"></div>
    <div class="chart" style="top:28px;padding:0 8px;display:flex;flex-direction:column;justify-content:center;gap:8px">
      <div class="co-cols" id="coCols"></div>
      <div class="co-bar-simple" id="coBar"></div>
      <div class="co-detail" id="coDetail"></div>
    </div>
  </section>
```

CSS 增补（`.co-col-danger` 规则组后面加蓝色变体，镜像 ok 的写法）：

```css
  .co-col-info{border-top:2px solid #38bdf8}
  .co-col-info b{color:#38bdf8}
  .co-col-info:hover{background:linear-gradient(180deg,rgba(56,189,248,.28),rgba(56,189,248,.04))!important;border-color:rgba(56,189,248,.55)}
  .co-col-info:hover b{color:#7dd3fc;text-shadow:0 0 10px rgba(56,189,248,.5)}
  .co-col-info.co-hi{background:linear-gradient(180deg,rgba(56,189,248,.35),rgba(56,189,248,.06))!important}
  .co-col-info.co-hi b{color:#7dd3fc!important;text-shadow:0 0 12px rgba(56,189,248,.5)}
```

徽章离线态（`.time .t-sync` 规则后追加）：

```css
  .time .t-badge.offline .t-dot{background:#fbbf24;box-shadow:0 0 6px #fbbf24,0 0 14px rgba(251,191,36,.45)}
  .time .t-badge.offline .t-sync{color:#fbbf24}
```

⑧ AI 终端五行（行 1176-1180）→ 占位一行；跑马灯 track（行 1186-1226）→ 清空：

```html
      <div class="ai-terminal" id="aiTerminal">
        <div class="ai-term-line">正在获取数据…</div>
      </div>
```

```html
      <div class="ai-ticker-track" id="aiTickerTrack"></div>
```

阶段面板（行 1013）：unit 初值改 `（0 个项目 · 采购流程 9 阶段）`；bridge 初值 `--p:0%` / `left:0%`（模块填真值）。

- [ ] **Step 2: 删除接管清单里的六段内联 JS**

按上面「内联 JS 删除/保留清单」1-3、4、5、7 删段；删完全局 grep 复核：`grep -n "ease\b\|selectOrg\|donutSync\|budgets\[\|ptsB\|views\[" apps/bigscreen/src/app/page.html` 应无残留引用（保留清单里的代码不引用被删变量——执行时逐个确认编译期不再有 ReferenceError 风险）。

- [ ] **Step 3: 在模块文件追加 DOM 渲染区**

`apps/bigscreen/public/bigscreen-data.js` 末尾追加（完整代码）：

```js
// ═══════════════════ 浏览器端装配（node:test 导入时无 document → 不执行） ═══════════════════

const $ = (id) => document.getElementById(id);
const countUpText = (el, to, dur, decimals = 0) => {
  const start = performance.now();
  const fmt = (v) => (decimals > 0 ? v.toFixed(decimals) : Math.round(v).toLocaleString('zh-CN'));
  const step = (ts) => {
    const p = Math.min((ts - start) / dur, 1);
    const e = 1 - Math.pow(1 - p, 3);
    el.textContent = fmt(to * e);
    if (p < 1) requestAnimationFrame(step);
    else el.textContent = fmt(to);
  };
  requestAnimationFrame(step);
};

// ── KPI 八卡 ──
function renderKpi(o, first) {
  const cards = [...document.querySelectorAll('.kpi-row .kpi')];
  const defs = kpiCards(o);
  cards.forEach((card, i) => {
    const d = defs[i];
    if (!d) return;
    const val = card.querySelector('.val span');
    if (val) {
      if (first) countUpText(val, d.value, 1800, d.decimals);
      else val.textContent = d.main;
    }
    const sub = card.querySelector('.up');
    if (sub) sub.textContent = d.sub;
  });
}

// ── 趋势图 ──
let trendTip = null;
function renderTrend(o) {
  const svg = $('trendSvg');
  const dyn = $('trendDyn');
  if (!svg || !dyn) return;
  const geom = trendGeometry(o.monthly || []);
  if (!geom) {
    dyn.innerHTML = '<text x="207" y="70" fill="#5a7d96" font-size="12" text-anchor="middle">暂无数据</text>';
    return;
  }
  const { xs, nice, n, yOf } = geom;

  // 底色条（隔列）
  const slot = n > 1 ? xs[1] - xs[0] : 34;
  const bw = Math.min(34, slot);
  let bands = '';
  for (let i = 0; i < n; i += 2) {
    bands += `<rect x="${(xs[i] - bw / 2).toFixed(1)}" y="12" width="${bw.toFixed(1)}" height="112" fill="rgba(56,189,248,.025)"/>`;
  }

  // 横线 + Y 轴标签（5 条均分）
  const stepV = nice / 4;
  const fmtAxis = (v) => (v >= 1e8 ? (v / 1e8).toFixed(1) + '亿' : String(Math.round(v / 1e4)) + '万');
  let grid = '';
  for (let i = 0; i <= 4; i++) {
    const yy = 12 + i * 28;
    grid += `<line class="hline" x1="28" x2="412" y1="${yy}" y2="${yy}"/>`;
    grid += `<text class="label" x="2" y="${yy + 4}">${escHtml(fmtAxis(nice - i * stepV))}</text>`;
  }

  // X 轴月份标签
  const xLabels = geom.labels.map((t, i) => `<text x="${xs[i].toFixed(1)}" y="140">${escHtml(t)}</text>`).join('');

  // 差额柱（预算−成交，真实值）
  let diffs = '';
  for (let i = 0; i < n; i++) {
    const yb = yOf((o.monthly[i].budget));
    const yg = yOf((o.monthly[i].award));
    const h = Math.max(yg - yb, 0);
    if (h <= 1) continue;
    const b = Number(o.monthly[i].budget) || 0;
    const a = Number(o.monthly[i].award) || 0;
    const pct = b > 0 ? Math.round(((b - a) / b) * 100) : 0;
    diffs += `<rect x="${(xs[i] - 6).toFixed(1)}" y="${yb.toFixed(1)}" width="12" height="${h.toFixed(1)}" rx="2" fill="url(#diffGrad)" opacity="0.6">`
      + `<animate attributeName="opacity" values="0.4;0.7;0.4" dur="3s" repeatCount="indefinite" begin="${(i * 0.25).toFixed(2)}s"/></rect>`
      + `<text x="${xs[i].toFixed(1)}" y="${((yb + yg) / 2 + 3).toFixed(1)}" fill="#fbbf24" font-size="8" font-weight="700" text-anchor="middle">${pct}%</text>`;
  }

  // 垂直参考虚线
  const drops = xs.map((x) => `<line x1="${x.toFixed(1)}" y1="${yOf(o.monthly[0].budget).toFixed(1)}" x2="${x.toFixed(1)}" y2="124"/>`).join('')
    .replace(/y1="[^"]+"/, `y1="${yOf(o.monthly[0].budget).toFixed(1)}"`);

  // 粒子流（预算 5 粒 + 成交 4 粒）
  let particles = '';
  for (let i = 0; i < 5; i++) {
    const r = i < 2 ? 3.5 : i < 4 ? 2.5 : 2;
    const fill = i < 2 ? '#fff' : i < 4 ? '#7dd3fc' : '#bae6fd';
    particles += `<circle cx="0" cy="0" r="${r}" fill="${fill}"><animateMotion dur="${(4 + i * 1.2).toFixed(1)}s" repeatCount="indefinite" begin="${(i * 1.5).toFixed(1)}s" path="${geom.pathB}"/><animate attributeName="opacity" values="0;0.9;0" dur="2.5s" repeatCount="indefinite"/></circle>`;
  }
  for (let i = 0; i < 4; i++) {
    const r = i < 2 ? 2.5 : 2;
    const fill = i < 2 ? '#34d399' : '#a7f3d0';
    particles += `<circle cx="0" cy="0" r="${r}" fill="${fill}"><animateMotion dur="${(5 + i * 1.5).toFixed(1)}s" repeatCount="indefinite" begin="${(2 + i * 2)}s" path="${geom.pathG}"/><animate attributeName="opacity" values="0;0.85;0" dur="3s" repeatCount="indefinite"/></circle>`;
  }

  // 节点（预算蓝/成交绿两组）
  const mkNodes = (pts, color, glow) => pts.map((p, i) =>
    `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="5" fill="${color}" filter="url(#${glow})" opacity="0.8">`
    + `<animate attributeName="r" values="5;7;5" dur="3s" repeatCount="indefinite" begin="${(i * 0.25).toFixed(2)}s"/>`
    + `<animate attributeName="opacity" values="0.6;1;0.6" dur="3s" repeatCount="indefinite" begin="${(i * 0.25).toFixed(2)}s"/></circle>`
    + `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="2" fill="#fff"/>`).join('');

  const areaB = `${geom.pathB} L${xs[n - 1].toFixed(1)},124 L${xs[0].toFixed(1)},124Z`;
  const areaG = `${geom.pathG} L${xs[n - 1].toFixed(1)},124 L${xs[0].toFixed(1)},124Z`;

  dyn.innerHTML = `
    ${bands}
    ${grid}
    <path fill="url(#areaB)" d="${areaB}"/>
    <path fill="url(#areaG)" d="${areaG}"/>
    <path fill="none" stroke="url(#lineB)" stroke-width="2" d="${geom.pathB}"/>
    <path fill="none" stroke="url(#lineG)" stroke-width="2" d="${geom.pathG}"/>
    <g>${diffs}</g>
    <g stroke="rgba(160,200,230,.12)" stroke-width="0.5" stroke-dasharray="2 4">${drops}</g>
    <g>${particles}</g>
    <path fill="url(#shimmerGrad)" opacity="0.35" d="${areaB}"><animateTransform attributeName="transform" type="translate" values="-420,0;420,0" dur="6s" repeatCount="indefinite"/></path>
    <g class="trend-node-group">${mkNodes(geom.ptsB, '#38bdf8', 'nodeGlowB')}</g>
    <g class="trend-node-group">${mkNodes(geom.ptsG, '#34d399', 'nodeGlowG')}</g>
    <g fill="#8aabc0" font-size="9" text-anchor="middle">${xLabels}</g>
    <line id="trendCursor" x1="0" y1="12" x2="0" y2="110" stroke="rgba(255,255,255,.2)" stroke-dasharray="4 6" stroke-width="1" style="display:none"/>
  `;

  // 悬浮提示 + 游标
  if (!trendTip) {
    trendTip = document.createElement('div');
    trendTip.style.cssText = 'position:absolute;background:rgba(4,28,64,.92);border:1px solid rgba(56,189,248,.35);border-radius:5px;padding:8px 12px;font-size:10px;color:#c8e0f0;pointer-events:none;z-index:20;display:none;white-space:nowrap;line-height:1.6';
    (svg.parentElement || svg).appendChild(trendTip);
  }
  const cursor = dyn.querySelector('#trendCursor');
  for (let i = 0; i < n; i++) {
    const hb = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    hb.setAttribute('x', (xs[i] - 16).toFixed(1));
    hb.setAttribute('y', '10');
    hb.setAttribute('width', '32');
    hb.setAttribute('height', '110');
    hb.setAttribute('fill', 'transparent');
    hb.setAttribute('cursor', 'crosshair');
    const m = o.monthly[i];
    hb.addEventListener('mouseenter', () => {
      const b = Number(m.budget) || 0;
      const a = Number(m.award) || 0;
      trendTip.innerHTML = `<b style="color:#38bdf8">预算</b> ${formatWan(b)}万<br><b style="color:#34d399">成交</b> ${formatWan(a)}万<br><b style="color:#fbbf24">差额</b> ${formatWan(b - a)}万`;
      trendTip.style.display = 'block';
      cursor.setAttribute('x1', String(xs[i]));
      cursor.setAttribute('x2', String(xs[i]));
      cursor.style.display = '';
    });
    hb.addEventListener('mouseleave', () => { trendTip.style.display = 'none'; cursor.style.display = 'none'; });
    hb.addEventListener('mousemove', (e) => {
      const r = svg.getBoundingClientRect();
      const s = r.width / 410;
      trendTip.style.left = e.clientX - r.left + 16 + 'px';
      trendTip.style.top = e.clientY - r.top - 42 + 'px';
    });
    svg.appendChild(hb);
  }
}

// ── 方式分布（横条 + 底部金额框随轮播） ──
let methodTimer = null;
function renderMethods(o) {
  const items = groupTopNPlusOther(o.methods || [], 5);
  const total = items.reduce((s, i) => s + i.count, 0) || 1;
  const host = $('procBarsHost');
  if (host) {
    host.innerHTML = items.map((it, i) => {
      const c = METHOD_COLORS[i % METHOD_COLORS.length];
      const pct = Math.round((it.count / total) * 100);
      return `<div class="proc-bar"><span style="color:${c}">${escHtml(it.name)}</span><div class="proc-bar-fill" style="background:${c};--pct:${pct}"><em>${it.count} 轮次</em></div><b>${pct}%</b></div>`;
    }).join('');
  }
  const foot = $('procFoot');
  if (foot) foot.textContent = `总计 ${o.kpi.rounds.total} 轮次 · 覆盖 ${(o.methods || []).length} 种采购方式`;

  // 轮播高亮：底部金额框展示当前方式的预算/成交（真实值）
  const bars = [...document.querySelectorAll('#donutPanel .proc-bar-fill')];
  const budgetVal = $('procBudgetVal');
  const contractVal = $('procContractVal');
  const glow = $('procBudgetGlow');
  clearInterval(methodTimer);
  if (!bars.length || !budgetVal) return;
  let idx = 0;
  const step = () => {
    bars.forEach((b) => { b.style.opacity = '0.72'; b.style.filter = 'brightness(1)'; });
    const bar = bars[idx % bars.length];
    const it = items[idx % items.length];
    const c = METHOD_COLORS[idx % items.length % METHOD_COLORS.length];
    if (bar) { bar.style.opacity = '1'; bar.style.filter = 'brightness(1.25) drop-shadow(0 0 6px currentColor)'; }
    budgetVal.textContent = '¥' + moneyText(it.budget || 0);
    contractVal.textContent = '¥' + moneyText(it.award || 0);
    budgetVal.style.color = c;
    contractVal.style.color = c;
    if (glow) glow.style.boxShadow = `inset 0 0 20px ${c}22, 0 0 12px ${c}14`;
    budgetVal.classList.add('bump');
    contractVal.classList.add('bump');
    setTimeout(() => { budgetVal.classList.remove('bump'); contractVal.classList.remove('bump'); }, 200);
    idx = (idx + 1) % items.length;
  };
  step();
  methodTimer = setInterval(step, 1800);
}

// ── 环形面板（部门分布 / 结果状态分布） ──
const donutPanels = [];
let donutLoopOn = false;
function collectDonutSync() {
  donutPanels.length = 0;
  for (const sel of ['#notice', '#archive']) {
    const p = document.querySelector(sel);
    if (!p) continue;
    const rings = p.querySelectorAll('.zone-ring');
    if (rings.length) donutPanels.push({ rings, n: rings.length, last: -1 });
  }
}
function startDonutSyncLoop() {
  if (donutLoopOn) return;
  donutLoopOn = true;
  requestAnimationFrame(function sync(ts) {
    const a = ((ts % 6000) / 6000) * 360;
    donutPanels.forEach((d) => {
      const segAngle = 360 / d.n;
      const seg = Math.floor(((a + segAngle / 2) % 360) / segAngle);
      if (seg !== d.last) {
        d.rings.forEach((r) => r.classList.remove('seg-hi'));
        if (d.rings[seg]) d.rings[seg].classList.add('seg-hi');
        d.last = seg;
      }
    });
    requestAnimationFrame(sync);
  });
}
function renderZone(sectionId, title, items, centerValue, first) {
  const section = document.getElementById(sectionId);
  if (!section) return;
  const titleEl = section.querySelector('.panel-title');
  if (titleEl && titleEl.childNodes[0]) titleEl.childNodes[0].nodeValue = title;
  const svg = section.querySelector('.zone-donut svg');
  const ctr = section.querySelector('.zone-ctr b');
  const list = section.querySelector('.zone-list');

  if (!items.length) {
    const C = 2 * Math.PI * 38;
    if (svg) svg.innerHTML = `<circle class="zone-ring" cx="55" cy="55" r="38" fill="none" stroke="#1e3a5f" stroke-width="14" stroke-dasharray="${C.toFixed(1)} 0" stroke-dashoffset="0"/>`;
    if (ctr) ctr.textContent = '—';
    if (list) list.innerHTML = '<div class="zone-lg"><span>暂无数据</span></div>';
    collectDonutSync();
    return;
  }

  const segs = donutSegments(items);
  if (svg) {
    svg.innerHTML = items.map((it, i) => {
      const c = ZONE_COLORS[i % ZONE_COLORS.length];
      return `<circle class="zone-ring" cx="55" cy="55" r="38" fill="none" stroke="${c}" stroke-width="14" stroke-dasharray="${segs[i].dash} ${segs[i].rest}" stroke-dashoffset="${segs[i].offset}"/>`;
    }).join('');
  }
  if (ctr) {
    if (first) countUpText(ctr, centerValue, 800);
    else ctr.textContent = String(centerValue);
  }
  if (list) {
    list.innerHTML = items.map((it, i) => {
      const c = ZONE_COLORS[i % ZONE_COLORS.length];
      return `<div class="zone-lg"><i style="background:${c};box-shadow:0 0 4px ${c}"></i><span>${escHtml(it.name)}</span><b style="color:${c}">${it.count}</b></div>`;
    }).join('');
    // 悬停高亮同步（事件委托——legend 行由本函数渲染）
    list.onmouseover = (e) => {
      const lg = e.target.closest('.zone-lg');
      if (!lg) return;
      const i = [...list.children].indexOf(lg);
      const ring = section.querySelectorAll('.zone-ring')[i];
      if (ring) { ring.style.opacity = '1'; ring.style.filter = 'brightness(1.3) drop-shadow(0 0 6px rgba(150,220,255,.30))'; }
    };
    list.onmouseout = (e) => {
      const lg = e.target.closest('.zone-lg');
      if (!lg) return;
      const i = [...list.children].indexOf(lg);
      const ring = section.querySelectorAll('.zone-ring')[i];
      if (ring) { ring.style.opacity = '0.72'; ring.style.filter = 'brightness(0.9)'; }
    };
  }
  collectDonutSync();
  startDonutSyncLoop();
}

// ── 项目阶段分布（九格 + 进度桥） ──
function renderStage(o) {
  const sec = document.getElementById('stage');
  if (!sec) return;
  const counts = new Map((o.stages.items || []).map((i) => [i.key, i.count]));
  const cards = [...sec.querySelectorAll('.s-card')];
  const total = o.stages.total || 0;
  PMI_STAGE_ORDER.forEach((key, idx) => {
    const cnt = counts.get(key) ?? 0;
    const card = cards[idx];
    if (!card) return;
    const pct = total > 0 ? Math.round((cnt / total) * 100) : 0;
    const numEl = card.querySelector('.sc-num');
    if (numEl) numEl.innerHTML = `${cnt}<span>个</span>`;
    const bar = card.querySelector('.sc-bar i');
    if (bar) bar.style.setProperty('--w', pct + '%');
    const pctEl = card.querySelector('.sc-pct');
    if (pctEl) pctEl.textContent = pct + '%';
  });
  const unit = sec.querySelector('.panel-title .unit');
  if (unit) unit.textContent = `（${total} 个项目 · 采购流程 9 阶段）`;
  const pct = stageBridgePct(o.stages.items || []);
  const fill = $('stageBridgeFill');
  const dot = $('stageBridgeDot');
  if (fill) fill.style.setProperty('--p', pct + '%');
  if (dot) dot.style.left = pct + '%';
}

// ── 开评标动态（原合同履约位） ──
let bidCycleTimer = null;
let bidPulseTimer = null;
function renderBidActivity(o) {
  const k = o.kpi.bids;
  const titleEl = $('coTitle');
  if (titleEl) titleEl.textContent = `（${k.total} 个投标项目）`;
  const total = k.total || 1;
  const defs = [
    { key: 'total', cls: 'co-col-info', n: k.total, span: '投标项目' },
    { key: 'progress', cls: 'co-col-ok', n: k.inProgress, span: '进行中' },
    { key: 'aborted', cls: 'co-col-danger', n: k.aborted, span: '已流标' },
  ];
  const cols = $('coCols');
  if (cols) {
    cols.innerHTML = defs.map((d) => `<div class="co-col ${d.cls}" data-key="${d.key}"><b>${d.n} 个</b><span>${d.span}</span></div>`).join('');
  }
  const bar = $('coBar');
  if (bar) {
    bar.innerHTML = defs
      .map((d) => {
        const pct = Math.round((d.n / total) * 100);
        return `<i style="--w:${pct}%;width:${pct}%;background:${d.cls === 'co-col-info' ? '#38bdf8' : d.cls === 'co-col-ok' ? '#34d399' : '#f87171'}" data-key="${d.key}"></i>`;
      })
      .join('');
  }

  // 列/条点击高亮 + 悬停联动（data-key 对齐）
  const hiCol = (key) => {
    document.querySelectorAll('#coCols .co-col').forEach((c) => c.classList.remove('co-hi'));
    document.querySelectorAll('#coBar i').forEach((s) => { s.style.filter = ''; s.style.boxShadow = ''; });
    if (!key) return;
    const col = document.querySelector(`#coCols .co-col[data-key="${key}"]`);
    const seg = document.querySelector(`#coBar i[data-key="${key}"]`);
    if (col) col.classList.add('co-hi');
    if (seg) { seg.style.filter = 'brightness(1.6)'; seg.style.boxShadow = '0 0 12px currentColor'; }
  };
  document.querySelectorAll('#coCols .co-col').forEach((col) => {
    col.addEventListener('click', () => hiCol(col.classList.contains('co-hi') ? null : col.getAttribute('data-key')));
    col.addEventListener('mouseenter', () => {
      const seg = document.querySelector(`#coBar i[data-key="${col.getAttribute('data-key')}"]`);
      if (seg && !col.classList.contains('co-hi')) { seg.style.filter = 'brightness(1.5)'; seg.style.boxShadow = '0 0 8px currentColor'; }
    });
    col.addEventListener('mouseleave', () => {
      const seg = document.querySelector(`#coBar i[data-key="${col.getAttribute('data-key')}"]`);
      if (seg && !col.classList.contains('co-hi')) { seg.style.filter = ''; seg.style.boxShadow = ''; }
    });
  });
  document.querySelectorAll('#coBar i').forEach((seg) => {
    seg.addEventListener('click', () => {
      const key = seg.getAttribute('data-key');
      const on = document.querySelector(`#coCols .co-col.co-hi[data-key="${key}"]`);
      hiCol(on ? null : key);
    });
    seg.addEventListener('mouseenter', () => {
      const col = document.querySelector(`#coCols .co-col[data-key="${seg.getAttribute('data-key')}"]`);
      if (col && !col.classList.contains('co-hi')) { col.style.transform = 'translateY(-3px)'; col.style.borderColor = 'rgba(80,230,255,.45)'; }
    });
    seg.addEventListener('mouseleave', () => {
      const col = document.querySelector(`#coCols .co-col[data-key="${seg.getAttribute('data-key')}"]`);
      if (col && !col.classList.contains('co-hi')) { col.style.transform = ''; col.style.borderColor = ''; }
    });
  });

  // 流标列周期脉冲（沿用原 danger pulse）
  clearInterval(bidPulseTimer);
  const dangerCol = document.querySelector('#coCols .co-col-danger');
  if (dangerCol) {
    bidPulseTimer = setInterval(() => {
      dangerCol.classList.add('pulse');
      setTimeout(() => dangerCol.classList.remove('pulse'), 2200);
    }, 8000);
  }

  // 循环行：真实投标项目（5 秒轮播，点击进下一行）
  clearInterval(bidCycleTimer);
  const detail = $('coDetail');
  if (!detail) return;
  const rows = (o.bids || []).map((b) =>
    `<b>${escHtml(b.name)}</b> · ${escHtml(b.stageLabel)}${b.openDate ? ` · ${String(b.openDate).slice(5).replace('-', '/')} 开标` : ''}`);
  let i = 0;
  const renderRow = () => {
    detail.innerHTML = rows.length ? rows[i % rows.length] : '暂无进行中的投标项目';
    i++;
  };
  renderRow();
  detail.style.cursor = 'pointer';
  detail.title = '点击切换下一项';
  detail.onclick = renderRow;
  bidCycleTimer = setInterval(renderRow, 5000);
}

// ── AI 终端 + 跑马灯 ──
function renderAiTerminal(o) {
  const term = $('aiTerminal');
  if (!term) return;
  const lines = aiTerminalLines(o);
  term.innerHTML = lines
    .map((l) => `<div class="ai-term-line"><span class="ai-tag ${l.cls}">${l.tag}</span>${l.html}</div>`)
    .join('');
}
function renderTicker(o) {
  const track = $('aiTickerTrack');
  if (!track) return;
  const items = tickerItems(o);
  const one = items
    .map((it) => `<span class="ai-ticker-item"><span class="ai-ticker-dot ${it.dot}"></span>${it.html}</span>`)
    .join('<span class="ai-ticker-sep"></span>');
  if (!one) { track.innerHTML = ''; return; }
  // 首尾重复闭环（track 平移动画按 -50% 无缝循环）
  track.innerHTML = one + '<span class="ai-ticker-sep"></span>' + one + '<span class="ai-ticker-sep"></span>';
}

// ── 徽章 + 总渲染 + 加载 ──
function setBadge(ok) {
  const badge = document.querySelector('.t-badge');
  const label = document.querySelector('.t-sync');
  if (!badge || !label) return;
  badge.classList.toggle('offline', !ok);
  label.textContent = ok ? '数据同步' : '连接中断';
}
function renderOverview(o, first) {
  renderKpi(o, first);
  renderTrend(o);
  renderMethods(o);
  renderZone('notice', '采购部门分布', groupTopNPlusOther(o.departments || [], 4), o.kpi.rounds.total, first);
  renderZone(
    'archive',
    '采购结果分布',
    (o.resultStatus || []).map((r) => ({ name: r.label, count: r.count })),
    o.kpi.rounds.total,
    first,
  );
  renderStage(o);
  renderBidActivity(o);
  renderAiTerminal(o);
  renderTicker(o);
}
async function loadOverview(first) {
  try {
    const res = await fetch('/api/bigscreen/overview');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    renderOverview(await res.json(), first);
    setBadge(true);
  } catch (e) {
    setBadge(false);
  }
}
if (typeof document !== 'undefined') {
  // 入口：首渲染带计数动画；其后每 60 秒静默刷新（不重播入场）
  loadOverview(true);
  setInterval(() => loadOverview(false), 60000);
}
```

- [ ] **Step 4: page.html 引入模块脚本**

`</script>`（行 1984）之后、`</body>` 之前加：

```html
<script type="module" src="/bigscreen-data.js"></script>
```

- [ ] **Step 5: 内联脚本语法冒烟**

```bash
sed -n '/^<script>$/,/^<\/script>$/p' apps/bigscreen/src/app/page.html | sed '1d;$d' > /tmp/bigscreen-inline.js
node --check /tmp/bigscreen-inline.js   # 经典脚本按 CJS 校验，语法错会报
grep -c "trendDyn\|procBarsHost\|coTitle\|aiTickerTrack" apps/bigscreen/src/app/page.html  # 容器 id 齐全
```

- [ ] **Step 6: 测试 + 页面冒烟**

```bash
cd apps/bigscreen && npm test                       # 纯函数测试仍绿（DOM 区对 node 导入无副作用）
curl -s http://127.0.0.1:3010/ | grep -c "bigscreen-data.js"   # 模块已引入
curl -s http://127.0.0.1:3010/bigscreen-data.js | head -c 200 # 静态资源可访问（text/javascript）
```

- [ ] **Step 7: 提交**

```bash
git add apps/bigscreen/src/app/page.html apps/bigscreen/public/bigscreen-data.js
git commit -m "feat(bigscreen): 大屏全面板接真实数据——KPI/趋势/方式/部门/结果/阶段/开评标动态/AI 终端与跑马灯换真值，两面板换主题，删假组织选择器"
git show --stat HEAD
```

---

### Task 4: 端到端验证收尾

**Files:** 无新文件（验证 + 可能的小修）

- [ ] **Step 1: 后端全量相关验证**

```bash
cd apps/api && pnpm exec jest src/bigscreen/bigscreen.service.spec.ts
pnpm --filter api lint 2>/dev/null | tail -5   # 如 api lint 覆盖新目录（tsc 含在 verify）
npx tsc --noEmit -p apps/api/tsconfig.json 2>&1 | tail -5   # 或走 pnpm verify 一把过
```

- [ ] **Step 2: 端到端冒烟（真实链路）**

```bash
# ① 端点直连（dev API watch 重编译后）
curl -s http://127.0.0.1:4001/api/bigscreen/overview | python3 -c "import json,sys;d=json.load(sys.stdin);k=d['kpi'];print('rounds',k['rounds']);print('savings',k['savings']);print('stages',d['stages']['total']);print('bids',k['bids']);print('monthly[0]',d['monthly'][0])"
# 期望：rounds.total=167、awarded=154、savings.ratePct=15.1、stages.total=7、bids.total=10、monthly[0].month='2026-02'
# ② 经 :3010 门户转发（浏览器同链路）
curl -s http://127.0.0.1:3010/api/bigscreen/overview | head -c 300
# ③ 页面本体可服务
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3010/
```

- [ ] **Step 3: 项目闸**

```bash
bash scripts/copy-lint.sh            # 中文文案闸（page.html/模块文案全中文，无环境细节）
node scripts/check-hand-class-color.mjs --ci   # 不涉及（bigscreen 不在五门户手写类清单内；跑了也不该红）
pnpm verify                          # 全量：shared 三包 build→prisma→api tsc/lint/单测→8 门户 tsc→五闸→node:test
```

- [ ] **Step 4: 收尾提交（如有闸修或小修）+ 汇报**

- [ ] **Step 5: 验收要点（汇报给用户）**

- 8 张 KPI 卡、趋势、方式、部门、结果、阶段、开评标动态、AI 终端、跑马灯全部显示 dev 库真实数字（167 轮次/7 在办项目/9 已发布公告等），与 :3005/:3011 同口径可复现；
- 供应商/专家两面板原样未动；
- 右上角假选择器已收成静态标签；
- 断 API（停 :4001）时徽章转「连接中断」、面板内容保留不假造——恢复后 60 秒内自愈；
- `pnpm verify` 全绿。

---

## Self-Review 记录

- **Spec 覆盖**：端点契约（Task 1）/ 面板映射 12 项（Task 3 renderOverview 全覆盖——KPI、趋势、方式、部门、结果、阶段、开评标、AI 终端、跑马灯、选择器删除）/ 降级与空态（renderZone 空态、renderTrend 空态、tickerItems 空、AI 终端省略行）/ 60 秒刷新 / 测试两份 / 部署注记——全覆盖。
- **一致性**：`groupTopNPlusOther` 在 spec 里部门分布写「服务端截断」，计划统一为「服务端回全量、前端纯函数截断」（一处实现两面板共用，契约形状不变）——记录为实施偏差，比 spec 更收敛。spec 面板映射表里「其他 20」由 17+2+1=20 验证一致（dev 库 续约17+直接委托2+未填1）。
- **类型一致性**：`trendGeometry` 返回 `yOf` 计划 Task 3 用到——Task 2 Produces 列表补上；`kpiCards` 返回 `{value, decimals, main, sub}`（测试用 value/decimals，DOM 用 main）。