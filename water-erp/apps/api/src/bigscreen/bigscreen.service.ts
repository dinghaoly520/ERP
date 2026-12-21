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
    const pushStatus = (key: ResultStatus, label: string) => {
      const count = statusMap.get(key) ?? 0;
      if (count > 0) resultStatus.push({ key, label, count });
    };
    pushStatus(ResultStatus.AWARDED, RESULT_STATUS_LABEL.AWARDED);
    pushStatus(ResultStatus.PENDING, RESULT_STATUS_LABEL.PENDING);
    pushStatus(ResultStatus.CANCELLED, RESULT_STATUS_LABEL.CANCELLED);
    if (abnormalCount > 0) resultStatus.push({ key: 'ABNORMAL', label: '未成交', count: abnormalCount });

    // 最近成交：findMany 已按 procurementDate 倒序（PG DESC 缺省 NULLS FIRST，空日期会排到最前），
    // 无日期/无名/零额行一并剔除，取前 8
    const awardedRecent = rounds
      .filter(
        (r) =>
          r.resultStatus === ResultStatus.AWARDED &&
          r.procurementDate &&
          r.awardedSupplierName &&
          num(r.awardAmount) > 0,
      )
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
      items: PMI_STAGE_ORDER.map((key) => ({
        key,
        label: PMI_STAGE_LABEL[key],
        count: stageMap.get(key) ?? 0,
      })).filter((s) => s.count > 0),
    };

    // ── 公告：计数 + 最新已发布 8 条 ──
    const typeLabelMap: Record<string, string> = { ...ANNOUNCEMENT_TYPE_LABELS };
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
      typeLabel: typeLabelMap[a.type] ?? '公告',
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
        pmi: {
          active: pmiCount('ACTIVE'),
          archived: pmiCount('ARCHIVED'),
          terminated: pmiCount('TERMINATED'),
        },
        announcements: {
          total: annGroups.reduce((s, g) => s + g._count, 0),
          published: annGroups.find((g) => g.status === 'PUBLISHED')?._count ?? 0,
        },
        bids: { total: bidTotal, inProgress: bidCountOf([...IN_PROGRESS_BID_STAGES]), aborted: bidCountOf(['ABORTED']) },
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