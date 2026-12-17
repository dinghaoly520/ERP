import { Injectable } from '@nestjs/common';
import { AttachmentType, BidStage, ResultStatus, type Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type { CompanyWhere } from '../company/company-scope';
import { STAGE_LABELS } from '../progress/progress.service';
import { stripAnnouncementTitlePrefix } from '../common/announcement-title.util';

/** PMI 九阶段序（态势状态行判定「已进入开标评标阶段」用；键集同 STAGE_LABELS） */
const PMI_STAGE_ORDER: Record<string, number> = {
  PROCUREMENT_DEMAND: 1,
  INITIATION: 2,
  TENDER_DOCUMENT: 3,
  SUPPLIER_INVITATION: 4,
  PUBLIC_ANNOUNCEMENT: 5,
  EXPERT_SELECTION: 6,
  BID_EVALUATION: 7,
  AWARD_DECISION: 8,
  CONTRACT: 9,
  DIRECT_PURCHASE_FILING: 10,
};

function decimalToNumber(value: unknown) {
  if (value == null) {
    return 0;
  }

  if (typeof value === 'number') {
    return value;
  }

  if (typeof value === 'string') {
    return Number.parseFloat(value) || 0;
  }

  if (typeof value === 'object' && value && 'toString' in value) {
    return Number.parseFloat(String(value)) || 0;
  }

  return 0;
}

function formatWan(value: number) {
  return `${(value / 10000).toFixed(1)} 万`;
}

/** 展示日期标签：采购日缺省回退立项日（与趋势图「采购日 ?? 立项日」同口径，消灭「未填」） */
function procurementDateLabel(round: { procurementDate: Date | null; project: { createdAt: Date } }) {
  const d = round.procurementDate ?? round.project.createdAt;
  return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日`;
}

/** 参与供应商数：台账轮次的供应商名单在 biddingUnits 文本（顿号/逗号/换行分隔），
 *  participants 关系多为空——优先解析文本，回退关系计数。 */
function participantCountOf(round: { biddingUnits: string | null; participants: unknown[] }) {
  const text = round.biddingUnits?.trim();
  if (text) {
    const parts = text.split(/[、,，;；\n\r]+/).map((s) => s.trim()).filter(Boolean);
    if (parts.length > 0) return parts.length;
  }
  return round.participants.length;
}

function startOfDay(value: string) {
  return new Date(`${value}T00:00:00+08:00`);
}

/** 公司龙虎榜行（:3011）——awardedCount/abnormalCount 为简化口径（见 getCompanyRanking 注释） */
export interface CompanyRankingRow {
  companyId: string;
  companyName: string;
  totalCount: number;
  awardedCount: number;
  awardAmount: number;
  savings: number;
  abnormalCount: number;
}

function endOfDay(value: string) {
  return new Date(`${value}T23:59:59.999+08:00`);
}

function diffDays(from: Date, to: Date) {
  const ms = to.getTime() - from.getTime();
  return Math.max(0, Math.ceil(ms / (1000 * 60 * 60 * 24)));
}

/** ISO 日期整移一年（02-29 闰年回夹平年 02-28）——同比窗计算（:3011 项目盘点/金额同比） */
function shiftYearIsoB(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  let t = new Date(Date.UTC(y - 1, m - 1, d));
  if (t.getUTCMonth() !== m - 1) t = new Date(Date.UTC(y - 1, m, 0)); // 溢出=平年二月，取月末
  return t.toISOString().slice(0, 10);
}

/** 窗口参卫兵：仅收 YYYY-MM-DD 且可析；非法按缺省处理（防 Invalid Date 穿 Prisma 抛 500） */
export function validIsoDate(v?: string): string | undefined {
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return undefined;
  return Number.isNaN(new Date(`${v}T00:00:00+08:00`).getTime()) ? undefined : v;
}

/** 服务器本地日历日 ISO（同比窗终点兜底） */
function nowIsoB(): string {
  const n = new Date();
  return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
}

/** 环比上期窗口：一律「紧邻等长前移」——上期 = [起始-L 天, 起始前一日]，L=当前区间天数。
 *  双边界（自定义区间）L=end-start+1；仅起始日（本月/季/年至今口径）L=起始..今天（服务器日期），
 *  上期终点恒为起始前一日、起点随今日推进逐日回退——与自定义区间同语义（R2-1，2026-10-27：
 *  旧实现「上月整月」违反 spec P0-2 等长前移，月内环比系统性偏差）。
 *  起始日在未来（L≤0）或无起始日（"全部"）无上期。
 *  纯日期运算按 UTC 解析/序列化（与机器时区无关，结果确定）；入库边界仍走 startOfDay/endOfDay(+08:00)。 */
export function priorWindow(
  startDate?: string,
  endDate?: string,
  now: Date = new Date(),
): { startDate: string; endDate: string } | null {
  if (!startDate) return null;
  const DAY = 24 * 3600 * 1000;
  const start = new Date(`${startDate}T00:00:00.000Z`);
  let spanDays: number;
  if (endDate) {
    const end = new Date(`${endDate}T00:00:00.000Z`);
    spanDays = Math.round((end.getTime() - start.getTime()) / DAY) + 1;
  } else {
    // 月/季/年至今：L = 起始..今天（含头尾），按服务器本地日历日
    const today = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
    spanDays = Math.round((today.getTime() - start.getTime()) / DAY) + 1;
  }
  if (spanDays <= 0) return null;
  const prevEnd = new Date(start.getTime() - 1); // 起始前一日末
  const prevStart = new Date(prevEnd.getTime() + 1 - spanDays * DAY);
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  return { startDate: iso(prevStart), endDate: iso(prevEnd) };
}

@Injectable()
export class DashboardService {
  constructor(private readonly prisma: PrismaService) {}

  async getDashboard(
    startDate?: string,
    endDate?: string,
    companyFilter?: CompanyWhere,
    compare = false,
  ) {
    startDate = validIsoDate(startDate);
    endDate = validIsoDate(endDate);
    // 公司隔离：where 注入 companyId，轮次主查询与附件统计（经 procurementRound 关联）同时生效
    const where = {
      ...companyFilter,
      // 2026-10-28 口径收口：排除回收站轮次（与台账 buildListWhere 默认 ACTIVE 同口径——
      // 此前驾驶舱/移动端统计含已回收轮次，列表页不可见的行计入 KPI）
      isRecycled: false,
      // 2026-11-17 用户裁定：数据库不记录已终止项目的数据——终止轮次（项目终止联动落账
      // resultStatus=CANCELLED）从数据库视图与 KPI（趋势/部门/公司/方式/未成交预算等）整体排除；
      // 台账（/procurements）保留终止轮次留痕，不受影响
      resultStatus: { not: ResultStatus.CANCELLED },
      // R6-6②（2026-09-30 审计 A1）：单边日期也生效（与台账 buildListWhere 对齐）——
      // 此前 && 才拼过滤，用户只填起始日点"应用"→后端完全不过滤，按钮却显示已过滤区间。
      // 日期口径注明：此过滤只作用于 procurementDate；趋势分桶宣称"缺省回退立项日"
      // 仅在桶内成立——无采购日的轮次带日期条件即从全部统计消失（已知口径限制）。
      ...((startDate || endDate)
        ? {
            procurementDate: {
              ...(startDate ? { gte: startOfDay(startDate) } : {}),
              ...(endDate ? { lte: endOfDay(endDate) } : {}),
            },
          }
        : {}),
    };

    const rounds = await this.prisma.procurementRound.findMany({
      where,
      orderBy: [{ procurementDate: 'asc' }, { createdAt: 'asc' }],
      include: {
        project: true,
        department: true,
        company: true,
        awardedSupplier: true,
        participants: {
          include: {
            supplier: true,
          },
        },
      },
    });

    const totalCount = rounds.length;

    // 进行中项目（2026-12-17 用户裁定「显示完成率须把进行中的项目一起计算」）：台账轮次只覆盖
    // 已发生的采购（归档/手工登记），在办项目管理项没有轮次行——完成率分母按 公司/部门 归属
    // 补计在办项目数（分子维持已成交轮次）。区间过滤沿用轮次的已知口径限制：带日期区间时按
    // 立项日落桶，无立项日的在办项目不计入（同无采购日轮次从区间统计消失的既有行为）。
    const activeItems = await this.prisma.projectManagementItem.findMany({
      where: {
        status: 'ACTIVE',
        ...(companyFilter ?? {}),
        ...((startDate || endDate)
          ? {
              initiationDate: {
                ...(startDate ? { gte: startOfDay(startDate) } : {}),
                ...(endDate ? { lte: endOfDay(endDate) } : {}),
              },
            }
          : {}),
      },
      select: {
        title: true,
        procurementMethod: true,
        budgetAmount: true,
        initiationDate: true,
        currentStage: true,
        requesterDepartment: true,
        company: { select: { name: true } },
      },
    });
    /** 在办项目行（下钻清单用）：日期取立项日，与轮次行的采购日同款式（M月D日）；
     *  stage=PMI 阶段键（2026-12-17 用户裁定：进行中项目显示当前所在步骤），标签由前端按共享包映射 */
    const activeRowOf = (it: (typeof activeItems)[number]) => ({
      name: it.title,
      date: it.initiationDate
        ? `${it.initiationDate.getUTCMonth() + 1}月${it.initiationDate.getUTCDate()}日`
        : '',
      method: it.procurementMethod || '未填',
      stage: it.currentStage ?? '',
      budgetLabel: formatWan(decimalToNumber(it.budgetAmount)),
    });
    const activeByDepartment = new Map<string, ReturnType<typeof activeRowOf>[]>();
    const activeByCompany = new Map<string, ReturnType<typeof activeRowOf>[]>();
    for (const it of activeItems) {
      const row = activeRowOf(it);
      const dept = it.requesterDepartment?.trim() || '未归属部门';
      (activeByDepartment.get(dept) ?? activeByDepartment.set(dept, []).get(dept)!).push(row);
      const comp = it.company?.name ?? '未归属公司';
      (activeByCompany.get(comp) ?? activeByCompany.set(comp, []).get(comp)!).push(row);
    }
    const completedCount = rounds.filter(
      (item) => item.resultStatus === ResultStatus.AWARDED,
    ).length;
    // 异常口径（2026-09-28 审计 P1）：非 AWARDED 即异常会把正常在途（PENDING）项目全算进
    // "异常/风险/未成交"——与同页 resultStats 的 已成交/待处理/未成交 三分类互相矛盾。
    // 现剔除 PENDING：异常=真实异常态（审核未过/需修改文件/无效响应/取消/终止等）。
    const abnormalCount = rounds.filter(
      (item) => item.resultStatus !== ResultStatus.AWARDED && item.resultStatus !== ResultStatus.PENDING,
    ).length;

    const totalBudget = rounds.reduce((sum, item) => {
      return sum + decimalToNumber(item.budgetAmount);
    }, 0);
    const awardedBudget = rounds.reduce((sum, item) => {
      if (item.resultStatus !== ResultStatus.AWARDED) {
        return sum;
      }
      return sum + decimalToNumber(item.budgetAmount);
    }, 0);
    const pendingBudget = rounds.reduce((sum, item) => {
      if (item.resultStatus === ResultStatus.AWARDED) {
        return sum;
      }
      return sum + decimalToNumber(item.budgetAmount);
    }, 0);
    const totalAward = rounds.reduce((sum, item) => {
      return sum + decimalToNumber(item.awardAmount);
    }, 0);
    const totalSavings = rounds.reduce((sum, item) => {
      const budget = decimalToNumber(item.budgetAmount);
      const award = decimalToNumber(item.awardAmount);
      if (
        item.resultStatus === ResultStatus.AWARDED &&
        budget > 0 &&
        award > 0 &&
        budget >= award
      ) {
        return sum + (budget - award);
      }
      return sum;
    }, 0);

    // 2026-09-16 双节点趋势：X 轴桶 = 采购日 ?? 项目立项时间（消灭「未填」桶）；
    // initiated=立项节点计数（按项目立项日入桶），archived=归档节点计数（AWARDED 轮次按完成时点入桶）。
    const trendMap = new Map<
      string,
      {
        label: string;
        count: number;
        amount: number;
        initiated: number;
        archived: number;
        /** 节资率基数（2026-11-19 趋势图节资率图形）：仅口径内 AWARDED 轮参与——
         *  budget>0、award>0、budget>=award（同 getStats/dashboard 节资收口口径） */
        savingsBudget: number;
        savingsAward: number;
        projects: Array<{
          name: string;
          date: string;
          department: string;
          company: string;
          method: string;
          budgetLabel: string;
          awardLabel: string;
          status: string;
        }>;
      }
    >();
    const departmentMap = new Map<
      string,
      {
        amount: number;
        total: number;
        done: number;
        methodCount: Map<string, number>;
        projects: Array<{
          name: string;
          date: string;
          method: string;
          budgetLabel: string;
          awardLabel: string;
          status: string;
        }>;
      }
    >();
    // 公司维度分布（2026-10-23：部门归属在业务数据中近乎全空——7 轮仅 1 轮挂部门，
    // 部门分布退化成「未归属部门」大桶；公司归属 7/7 全满，领导驾驶舱的分布维度改用公司）
    const companyMap = new Map<
      string,
      {
        amount: number;
        total: number;
        done: number;
        methodCount: Map<string, number>;
        projects: Array<{
          name: string;
          date: string;
          method: string;
          budgetLabel: string;
          awardLabel: string;
          status: string;
        }>;
      }
    >();
    const methodMap = new Map<
      string,
      {
        count: number;
        amount: number;
        projects: Array<{
          name: string;
          date: string;
          department: string;
          company: string;
          budgetLabel: string;
          awardLabel: string;
          status: string;
        }>;
      }
    >();
    const supplierMap = new Map<
      string,
      {
        name: string;
        participatedCount: number;
        winCount: number;
        awardAmount: number;
        methodCount: Map<string, number>;
        deptCount: Map<string, number>;
        procurements: Array<{
          project: string;
          date: string;
          method: string;
          department: string;
          budgetLabel: string;
          result: string;
        }>;
        wins: Array<{
          project: string;
          date: string;
          method: string;
          department: string;
          awardAmountLabel: string;
        }>;
      }
    >();
    const resultStatusMap = new Map<string, { count: number; amount: number }>([
      ['已成交', { count: 0, amount: 0 }],
      ['待处理', { count: 0, amount: 0 }],
      ['未成交', { count: 0, amount: 0 }],
    ]);
    const reasonMap = new Map<
      string,
      {
        count: number;
        detail: string;
        projects: Array<{
          name: string;
          date: string;
          department: string;
          budgetLabel: string;
          reason: string;
        }>;
      }
    >();

    const trendBucketOf = (d: Date) =>
      `${d.getUTCMonth() + 1}/${String(d.getUTCDate()).padStart(2, '0')}`;
    // 桶 key 统一走「采购日 ?? 立项日」；立项/归档两个节点分别落各自日期的桶（缺失时落到主桶，保证计数不丢）
    const ensureBucket = (dateKey: string) => {
      let item = trendMap.get(dateKey);
      if (!item) {
        // label 从桶键解出 M/DD：仅承载立项/归档节点的桶（无采购日落点）也要与主桶同格式，
        // 否则时间轴上会混排 "2026-09-17" 与 "9/07"（2026-09-26 底部时间栏统一）
        item = {
          label: trendBucketOf(new Date(dateKey)),
          count: 0,
          amount: 0,
          initiated: 0,
          archived: 0,
          savingsBudget: 0,
          savingsAward: 0,
          projects: [],
        };
        trendMap.set(dateKey, item);
      }
      return item;
    };
    // R6-6③（2026-09-30 审计 A2）：归档节点改用 PMI 真实 archivedAt——轮次 updatedAt
    // 会被事后编辑（改成交额/回收站翻转）bump，归档柱漂移到操作日；无关联回退 updatedAt
    const pmiArchivedByRound = new Map<string, Date | null>(
      (await this.prisma.projectManagementItem.findMany({
        where: { archivedProcurementRoundId: { in: rounds.map(r => r.id) } },
        select: { archivedProcurementRoundId: true, archivedAt: true },
      })).map(m => [m.archivedProcurementRoundId as string, m.archivedAt]),
    );
    for (const round of rounds) {
      const archivedAt =
        round.resultStatus === ResultStatus.AWARDED
          ? (pmiArchivedByRound.get(round.id) ?? round.updatedAt)
          : null;
      // 主桶：采购日缺省回退立项日（项目立项时间兜底，消灭「未填」）
      const fallbackDate = round.procurementDate ?? round.project.createdAt;
      const dateKey = fallbackDate.toISOString().slice(0, 10);
      const trendItem = ensureBucket(dateKey);
      trendItem.label = trendBucketOf(fallbackDate);
      // 立项节点：按项目立项日落桶（同桶合并计数）
      const initDate = round.project.createdAt;
      ensureBucket(initDate.toISOString().slice(0, 10)).initiated += 1;
      if (archivedAt) {
        ensureBucket(archivedAt.toISOString().slice(0, 10)).archived += 1;
      }
      trendItem.count += 1;
      if (round.resultStatus === ResultStatus.AWARDED) {
        trendItem.amount += decimalToNumber(round.awardAmount);
        // 节资率基数：仅口径内轮次（同 getStats 收口口径），分母=这些轮的预算合计
        const svB = decimalToNumber(round.budgetAmount ?? 0);
        const svA = decimalToNumber(round.awardAmount);
        if (svB > 0 && svA > 0 && svB >= svA) {
          trendItem.savingsBudget += svB;
          trendItem.savingsAward += svA;
        }
      }
      trendItem.projects.push({
        name: round.project.name,
        date: procurementDateLabel(round),
        department: round.department?.name ?? '未归属部门',
        company: round.company?.name ?? round.companyName ?? '', // 2026-11-19：各部门分布标注公司
        method: round.procurementMethod ?? '未填',
        budgetLabel: formatWan(decimalToNumber(round.budgetAmount)),
        awardLabel:
          round.resultStatus === ResultStatus.AWARDED
            ? formatWan(decimalToNumber(round.awardAmount))
            : '-',
        status:
          round.resultStatus === ResultStatus.AWARDED
            ? '已成交'
            : round.resultStatus === ResultStatus.PENDING
              ? '待处理'
              : '未成交',
      });
      trendMap.set(dateKey, trendItem);

      const departmentName = round.department?.name ?? '未归属部门';
      const budgetValue =
        round.resultStatus === ResultStatus.AWARDED
          ? decimalToNumber(round.awardAmount)
          : decimalToNumber(round.budgetAmount);
      if (!departmentMap.has(departmentName)) {
        departmentMap.set(departmentName, {
          amount: 0,
          total: 0,
          done: 0,
          methodCount: new Map(),
          projects: [],
        });
      }
      const departmentItem = departmentMap.get(departmentName)!;
      departmentItem.amount += budgetValue;
      departmentItem.total += 1;
      if (round.resultStatus === ResultStatus.AWARDED) {
        departmentItem.done += 1;
      }
      if (round.procurementMethod) {
        const mc = departmentItem.methodCount.get(round.procurementMethod) ?? 0;
        departmentItem.methodCount.set(round.procurementMethod, mc + 1);
      }
      departmentItem.projects.push({
        name: round.project.name,
        date: procurementDateLabel(round),
        method: round.procurementMethod ?? '未填',
        budgetLabel: formatWan(decimalToNumber(round.budgetAmount)),
        awardLabel:
          round.resultStatus === ResultStatus.AWARDED
            ? formatWan(decimalToNumber(round.awardAmount))
            : '-',
        status:
          round.resultStatus === ResultStatus.AWARDED
            ? '已成交'
            : round.resultStatus === ResultStatus.PENDING
              ? '待处理'
              : '未成交',
      });
      departmentMap.set(departmentName, departmentItem);

      // 公司维度同口径聚合（镜像上方部门块）
      const companyName = round.company?.name ?? '未归属公司';
      if (!companyMap.has(companyName)) {
        companyMap.set(companyName, {
          amount: 0,
          total: 0,
          done: 0,
          methodCount: new Map(),
          projects: [],
        });
      }
      const companyItem = companyMap.get(companyName)!;
      companyItem.amount += budgetValue;
      companyItem.total += 1;
      if (round.resultStatus === ResultStatus.AWARDED) {
        companyItem.done += 1;
      }
      if (round.procurementMethod) {
        const cmc = companyItem.methodCount.get(round.procurementMethod) ?? 0;
        companyItem.methodCount.set(round.procurementMethod, cmc + 1);
      }
      companyItem.projects.push({
        name: round.project.name,
        date: procurementDateLabel(round),
        method: round.procurementMethod ?? '未填',
        budgetLabel: formatWan(decimalToNumber(round.budgetAmount)),
        awardLabel:
          round.resultStatus === ResultStatus.AWARDED
            ? formatWan(decimalToNumber(round.awardAmount))
            : '-',
        status:
          round.resultStatus === ResultStatus.AWARDED
            ? '已成交'
            : round.resultStatus === ResultStatus.PENDING
              ? '待处理'
              : '未成交',
      });
      companyMap.set(companyName, companyItem);

      const methodName = round.procurementMethod ?? '未填';
      if (!methodMap.has(methodName)) {
        methodMap.set(methodName, {
          count: 0,
          amount: 0,
          projects: [],
        });
      }
      const methodItem = methodMap.get(methodName)!;
      methodItem.count += 1;
      if (round.resultStatus === ResultStatus.AWARDED) {
        methodItem.amount += decimalToNumber(round.awardAmount);
      }
      methodItem.projects.push({
        name: round.project.name,
        date: procurementDateLabel(round),
        department: departmentName,
        company: round.company?.name ?? round.companyName ?? '', // 2026-12-17 全部公司视野标注公司
        budgetLabel: formatWan(decimalToNumber(round.budgetAmount)),
        awardLabel:
          round.resultStatus === ResultStatus.AWARDED
            ? formatWan(decimalToNumber(round.awardAmount))
            : '-',
        status:
          round.resultStatus === ResultStatus.AWARDED
            ? '已成交'
            : round.resultStatus === ResultStatus.PENDING
              ? '待处理'
              : '未成交',
      });
      methodMap.set(methodName, methodItem);

      for (const participant of round.participants) {
        const isWinner = round.awardedSupplierId === participant.supplierId;
        const deptName = round.department?.name ?? '未归属部门';
        const budgetLabel = formatWan(
          decimalToNumber(round.controlAmount || round.budgetAmount),
        );
        const procurementEntry = {
          project: round.project.name,
          date: procurementDateLabel(round),
          method: round.procurementMethod,
          department: deptName,
          budgetLabel,
          result: isWinner
            ? formatWan(decimalToNumber(round.awardAmount))
            : round.resultText || '未中标',
        };

        const supplierItem = supplierMap.get(participant.supplier.name) ?? {
          name: participant.supplier.name,
          participatedCount: 0,
          winCount: 0,
          awardAmount: 0,
          methodCount: new Map<string, number>(),
          deptCount: new Map<string, number>(),
          procurements: [] as Array<{
            project: string;
            date: string;
            method: string;
            department: string;
            budgetLabel: string;
            result: string;
          }>,
          wins: [] as Array<{
            project: string;
            date: string;
            method: string;
            department: string;
            awardAmountLabel: string;
          }>,
        };
        supplierItem.participatedCount += 1;

        const mc = supplierItem.methodCount.get(round.procurementMethod) ?? 0;
        supplierItem.methodCount.set(round.procurementMethod, mc + 1);

        const dc = supplierItem.deptCount.get(deptName) ?? 0;
        supplierItem.deptCount.set(deptName, dc + 1);

        supplierItem.procurements.push(procurementEntry);

        if (isWinner) {
          supplierItem.winCount += 1;
          supplierItem.awardAmount += decimalToNumber(round.awardAmount);
          supplierItem.wins.push({
            project: round.project.name,
            date: procurementEntry.date,
            method: round.procurementMethod,
            department: deptName,
            awardAmountLabel: formatWan(decimalToNumber(round.awardAmount)),
          });
        }
        supplierMap.set(participant.supplier.name, supplierItem);
      }

      // Fallback: also track the awarded supplier (even if no RoundParticipant records exist)
      if (
        round.awardedSupplier &&
        !round.participants.some((p) => p.supplierId === round.awardedSupplierId)
      ) {
        const deptName = round.department?.name ?? '未归属部门';
        const budgetLabel = formatWan(
          decimalToNumber(round.controlAmount || round.budgetAmount),
        );
        const awardLabel = formatWan(decimalToNumber(round.awardAmount));
        const procurementEntry = {
          project: round.project.name,
          date: procurementDateLabel(round),
          method: round.procurementMethod,
          department: deptName,
          budgetLabel,
          result: awardLabel,
        };

        const sItem = supplierMap.get(round.awardedSupplier.name) ?? {
          name: round.awardedSupplier.name,
          participatedCount: 0,
          winCount: 0,
          awardAmount: 0,
          methodCount: new Map<string, number>(),
          deptCount: new Map<string, number>(),
          procurements: [] as Array<{
            project: string;
            date: string;
            method: string;
            department: string;
            budgetLabel: string;
            result: string;
          }>,
          wins: [] as Array<{
            project: string;
            date: string;
            method: string;
            department: string;
            awardAmountLabel: string;
          }>,
        };
        sItem.participatedCount += 1;
        if (round.resultStatus === ResultStatus.AWARDED) {
          sItem.winCount += 1;
          sItem.awardAmount += decimalToNumber(round.awardAmount);
          sItem.wins.push({
            project: round.project.name,
            date: procurementEntry.date,
            method: round.procurementMethod,
            department: deptName,
            awardAmountLabel: awardLabel,
          });
        }
        const mc = sItem.methodCount.get(round.procurementMethod) ?? 0;
        sItem.methodCount.set(round.procurementMethod, mc + 1);
        const dc = sItem.deptCount.get(deptName) ?? 0;
        sItem.deptCount.set(deptName, dc + 1);
        sItem.procurements.push(procurementEntry);
        supplierMap.set(round.awardedSupplier.name, sItem);
      }

      // Fallback: use awardedSupplierName text when no participants OR linked supplier exist
      if (
        round.participants.length === 0 &&
        !round.awardedSupplier &&
        round.awardedSupplierName
      ) {
        const supplierName = round.awardedSupplierName.replace(/\n\s*/g, '').trim();
        if (supplierName) {
          const deptName = round.department?.name ?? '未归属部门';
          const budgetLabel = formatWan(decimalToNumber(round.controlAmount || round.budgetAmount));
          const awardLabel = formatWan(decimalToNumber(round.awardAmount));
          const dateStr = procurementDateLabel(round);

          const tItem = supplierMap.get(supplierName) ?? {
            name: supplierName,
            participatedCount: 0,
            winCount: 0,
            awardAmount: 0,
            methodCount: new Map<string, number>(),
            deptCount: new Map<string, number>(),
            procurements: [] as any[],
            wins: [] as any[],
          };
          tItem.participatedCount += 1;
          if (round.resultStatus === ResultStatus.AWARDED) {
            tItem.winCount += 1;
            tItem.awardAmount += decimalToNumber(round.awardAmount);
            tItem.wins.push({ project: round.project.name, date: dateStr, method: round.procurementMethod, department: deptName, awardAmountLabel: awardLabel });
          }
          tItem.procurements.push({ project: round.project.name, date: dateStr, method: round.procurementMethod, department: deptName, budgetLabel, result: awardLabel });
          const mc = tItem.methodCount.get(round.procurementMethod) ?? 0;
          tItem.methodCount.set(round.procurementMethod, mc + 1);
          const dc = tItem.deptCount.get(deptName) ?? 0;
          tItem.deptCount.set(deptName, dc + 1);
          supplierMap.set(supplierName, tItem);
        }
      }

      if (round.resultStatus === ResultStatus.AWARDED) {
        const result = resultStatusMap.get('已成交');
        if (result) {
          result.count += 1;
          result.amount += decimalToNumber(round.awardAmount);
        }
      } else if (round.resultStatus === ResultStatus.PENDING) {
        const result = resultStatusMap.get('待处理');
        if (result) {
          result.count += 1;
          result.amount += decimalToNumber(round.budgetAmount);
        }
      } else {
        const result = resultStatusMap.get('未成交');
        if (result) {
          result.count += 1;
          result.amount += decimalToNumber(round.budgetAmount);
        }
      }

      if (round.resultStatus !== ResultStatus.AWARDED && round.resultStatus !== ResultStatus.PENDING) {
        // 未成交原因分析（PENDING=在途不计入，2026-09-28 审计）。
        // 项目终止的轮次：分组用真实终止原因（resultText 只是「项目已终止」占位文案），
        // 原因各不相同 → 各自成组，符合「原因分析」按原因归类的语义。
        // resultText 短于 2 字（历史脏数据如 "1"）视为无效，回退通用文案
        const fallback = round.resultText && round.resultText.trim().length >= 2 ? round.resultText : null;
        const label = round.terminationReason || fallback || '待进一步处理';
        if (!reasonMap.has(label)) {
          reasonMap.set(label, {
            count: 0,
            detail: label,
            projects: [],
          });
        }
        const reasonItem = reasonMap.get(label)!;
        reasonItem.count += 1;
        reasonItem.projects.push({
          name: round.project.name,
          date: procurementDateLabel(round),
          department: round.department?.name ?? '未归属部门',
          budgetLabel: formatWan(decimalToNumber(round.budgetAmount)),
          reason: label,
        });
        reasonMap.set(label, reasonItem);
      }
    }

    let activeRun = 0;
    const trendSeries = [...trendMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, item]) => {
        activeRun += item.initiated - item.archived;
        return {
          date,
          label: item.label,
          count: item.count,
          amount: Number((item.amount / 10000).toFixed(1)),
          initiated: item.initiated,
          archived: item.archived,
          active: activeRun,
          /** 桶内节资率（%）：口径内无成交轮（或预算全 0）为 null，前端断线不内插 */
          savingsRate:
            item.savingsBudget > 0
              ? Math.round(((item.savingsBudget - item.savingsAward) / item.savingsBudget) * 1000) / 10
              : null,
          projects: item.projects,
        };
      });

    const departmentStats = [...departmentMap.entries()]
      .map(([name, item]) => {
        const topMethod =
          [...item.methodCount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ??
          '未知';
        // 分母 = 台账轮次 + 在办项目（同部门归属，见 activeByDepartment 构建注）；
        // 下钻清单 2026-12-17 起带全量：projectCount/activeCount/activeProjects（projects 不再截尾 8）
        const actives = activeByDepartment.get(name) ?? [];
        const denom = item.total + actives.length;
        return {
          name,
          amount: item.amount,
          amountLabel: formatWan(item.amount),
          completedRate: denom === 0 ? 0 : Math.round((item.done / denom) * 100),
          topMethod,
          projectCount: item.total,
          activeCount: actives.length,
          activeProjects: actives,
          projects: item.projects,
        };
      })
      .sort((left, right) => right.amount - left.amount)
      .slice(0, 6);

    const companyStats = [...companyMap.entries()]
      .map(([name, item]) => {
        const topMethod =
          [...item.methodCount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ??
          '未知';
        const actives = activeByCompany.get(name) ?? [];
        const denom = item.total + actives.length;
        return {
          name,
          amount: item.amount,
          amountLabel: formatWan(item.amount),
          completedRate: denom === 0 ? 0 : Math.round((item.done / denom) * 100),
          topMethod,
          projectCount: item.total,
          activeCount: actives.length,
          activeProjects: actives,
          projects: item.projects,
        };
      })
      .sort((left, right) => right.amount - left.amount)
      .slice(0, 6);

    const methodStats = [...methodMap.entries()]
      .map(([name, item]) => ({
        name,
        count: item.count,
        amount: item.amount,
        amountLabel: formatWan(item.amount),
        share:
          totalCount === 0 ? 0 : Math.round((item.count / totalCount) * 100),
        projects: item.projects.slice(-8),
      }))
      .sort((left, right) => right.count - left.count);

    const topEntries = (map: Map<string, number>, limit = 1) =>
      [...map.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit)
        .map(([name]) => name);

    const supplierStats = [...supplierMap.values()]
      .sort((left, right) => {
        if (right.winCount !== left.winCount) {
          return right.winCount - left.winCount;
        }
        return right.awardAmount - left.awardAmount;
      })
      /* 2026-11-19：6→12——:3011 供应商集中度 Top10 需更全名单（:3005 客户端
       * 自 slice(0,6) 展示面不变） */
      .slice(0, 12)
      .map((item) => {
        const topMethod = topEntries(item.methodCount)[0] ?? '未知';
        const topDepartment = topEntries(item.deptCount)[0] ?? '未知部门';
        const hitRate =
          item.participatedCount > 0
            ? Math.round((item.winCount / item.participatedCount) * 100)
            : 0;
        const tags: string[] = [];
        if (item.participatedCount >= 3) {
          tags.push(`${topDepartment}重点参与`);
        }
        if (hitRate >= 40) {
          tags.push(`${topMethod}优势`);
        }
        if (tags.length === 0) {
          tags.push(`${topDepartment}参与`, `${topMethod}`);
        }
        return {
          name: item.name,
          participatedCount: item.participatedCount,
          winCount: item.winCount,
          awardAmount: item.awardAmount,
          awardAmountLabel: formatWan(item.awardAmount),
          hitRate,
          topMethod,
          topDepartment,
          tags,
          recentProcurements: item.procurements.slice(-4),
          winProjects: item.wins.slice(-3),
        };
      });

    const resultStats = [...resultStatusMap.entries()].map(([label, item]) => ({
      label,
      count: item.count,
      amount: item.amount,
      amountLabel: formatWan(item.amount),
      accent: label === '已成交' ? 'blue' : label === '待处理' ? 'gold' : 'coral',
    }));

    const nonAwardReasons = [...reasonMap.entries()]
      .map(([label, item]) => ({
        label,
        count: item.count,
        detail: item.detail,
        projects: item.projects.slice(-8),
      }))
      .sort((left, right) => right.count - left.count)
      .slice(0, 5);

    const savingsRanking = rounds
      .filter((item) => {
        if (item.resultStatus !== ResultStatus.AWARDED) return false;
        const budget = decimalToNumber(item.budgetAmount);
        const award = decimalToNumber(item.awardAmount);
        return budget > 0 && award > 0;
      })
      .map((item) => {
        const budget = decimalToNumber(item.budgetAmount);
        const award = decimalToNumber(item.awardAmount);
        const savings = budget - award;
        const savingsRate = budget > 0 ? (savings / budget) * 100 : 0;
        return {
          project: item.project.name,
          department: item.department?.name ?? '未归属部门',
          company: item.company?.name ?? item.companyName ?? '', // 2026-11-19：节资率排行标注公司
          controlAmount: budget,
          awardAmount: award,
          savings,
          savingsRate: Math.round(savingsRate * 10) / 10,
          controlAmountLabel: formatWan(budget),
          awardAmountLabel: formatWan(award),
          savingsLabel: formatWan(savings),
          method: item.procurementMethod,
          date: procurementDateLabel(item),
          projectCode: item.project.projectCode ?? null,
          awardedSupplierName: item.awardedSupplier?.name ?? item.awardedSupplierName ?? null,
          participantCount: participantCountOf(item),
        };
      })
      .sort((a, b) => {
        if (b.savingsRate !== a.savingsRate)
          return b.savingsRate - a.savingsRate;
        return b.savings - a.savings;
      })
      // Top 10（2026-11-23 用户裁定：:3011 节资率项目排行 5→10；:3005 面板自切 5 不受影响）
      .slice(0, 10);

    // 节资公司/部门榜（2026-11-23 用户裁定：:3011 节资排行板块加部门维度，单公司时替代公司榜）
    // 口径同 summary.totalSavings——仅 AWARDED 且预算/成交为正、预算≥成交（超预算中标不计，
    // 榜单合计可与总览节资额对账）；部门键=公司×部门（同名部门跨公司各自成行，多公司视图标公司名）
    type SavingsBucket = { budget: number; award: number; count: number };
    const companySavingsMap = new Map<string, SavingsBucket & { companyId: string; companyName: string }>();
    const departmentSavingsMap = new Map<
      string,
      SavingsBucket & { department: string; companyId: string; companyName: string; topProject: string; topSavings: number }
    >();
    for (const item of rounds) {
      if (item.resultStatus !== ResultStatus.AWARDED) continue;
      const budget = decimalToNumber(item.budgetAmount);
      const award = decimalToNumber(item.awardAmount);
      if (!(budget > 0 && award > 0 && budget >= award)) continue;
      const savings = budget - award;
      const companyId = item.companyId ?? '';
      const companyName = item.company?.name ?? item.companyName ?? '未归属公司';
      const department = item.department?.name ?? '未归属部门';

      const c = companySavingsMap.get(companyId) ?? { companyId, companyName, budget: 0, award: 0, count: 0 };
      c.budget += budget;
      c.award += award;
      c.count += 1;
      companySavingsMap.set(companyId, c);

      const dKey = `${companyId}\u0000${department}`;
      const d =
        departmentSavingsMap.get(dKey) ??
        { department, companyId, companyName, budget: 0, award: 0, count: 0, topProject: '', topSavings: -1 };
      d.budget += budget;
      d.award += award;
      d.count += 1;
      if (savings > d.topSavings) {
        d.topSavings = savings;
        d.topProject = item.project.name;
      }
      departmentSavingsMap.set(dKey, d);
    }
    const savingsRankRow = (b: SavingsBucket) => ({
      savings: b.budget - b.award,
      savingsRate: b.budget > 0 ? Math.round(((b.budget - b.award) / b.budget) * 1000) / 10 : 0,
      count: b.count,
    });
    const companySavingsRanking = [...companySavingsMap.values()]
      .map((c) => ({ companyId: c.companyId, company: c.companyName, ...savingsRankRow(c) }))
      .filter((r) => r.savings > 0)
      .sort((a, b) => b.savings - a.savings);
    const departmentSavingsRanking = [...departmentSavingsMap.values()]
      .map((d) => ({ department: d.department, company: d.companyName, ...savingsRankRow(d), topProject: d.topProject }))
      .filter((r) => r.savings > 0)
      .sort((a, b) => b.savings - a.savings)
      .slice(0, 10);

    // 公司对比（2026-11-23 用户裁定：公司对比板块跟随页级时间/公司口径，弃首页龙虎榜固定月/年源）——
    // 轮次维度按窗聚合：轮次=全部非终止轮、已成交/成交额/成交预算=AWARDED 轮、节资口径同 summary
    // （AWARDED·预算≥成交，超预算中标计成交不计节资）、节资率=节资/成交预算（同总览）；
    // 异常=PMI TERMINATED 当前快照按公司（同总览「异常项目」口径，回收站不计；无轮次公司也列出）
    const cmpMap = new Map<string, { companyId: string; company: string; rounds: number; awarded: number; awardAmount: number; awardedBudget: number; savings: number }>();
    for (const item of rounds) {
      const companyId = item.companyId ?? '';
      const company = item.company?.name ?? item.companyName ?? '未归属公司';
      const c = cmpMap.get(companyId) ?? { companyId, company, rounds: 0, awarded: 0, awardAmount: 0, awardedBudget: 0, savings: 0 };
      c.rounds += 1;
      if (item.resultStatus === ResultStatus.AWARDED) {
        const budget = decimalToNumber(item.budgetAmount);
        const award = decimalToNumber(item.awardAmount);
        c.awarded += 1;
        c.awardAmount += award;
        c.awardedBudget += budget;
        if (budget > 0 && award > 0 && budget >= award) c.savings += budget - award;
      }
      cmpMap.set(companyId, c);
    }
    const terminatedGroups = await this.prisma.projectManagementItem.groupBy({
      by: ['companyId', 'companyName'],
      _count: { _all: true },
      where: { ...companyFilter, status: 'TERMINATED' },
    });
    const cmpRows = [...cmpMap.values()];
    for (const g of terminatedGroups) {
      const companyId = g.companyId ?? '';
      if (!cmpMap.has(companyId)) {
        cmpRows.push({ companyId, company: g.companyName?.trim() || '未归属公司', rounds: 0, awarded: 0, awardAmount: 0, awardedBudget: 0, savings: 0 });
      }
    }
    const terminatedOf = new Map<string, number>();
    for (const g of terminatedGroups) terminatedOf.set(g.companyId ?? '', (terminatedOf.get(g.companyId ?? '') ?? 0) + g._count._all);
    const companyComparison = cmpRows
      .map((c) => ({
        ...c,
        savingsRate: c.awardedBudget > 0 ? Math.round((c.savings / c.awardedBudget) * 1000) / 10 : 0,
        abnormal: terminatedOf.get(c.companyId) ?? 0,
      }))
      .sort((a, b) => b.awardAmount - a.awardAmount || a.company.localeCompare(b.company, 'zh'));

    const now = new Date();
    // 风险预警同异常口径（2026-09-28）：PENDING=在途不算风险，避免全库在途项目刷屏
    const riskProjects = rounds
      .filter((item) => item.resultStatus !== ResultStatus.AWARDED && item.resultStatus !== ResultStatus.PENDING)
      .map((item) => ({
        project: item.project.name,
        department: item.department?.name ?? '未归属部门',
        reason: item.resultText || '待进一步处理',
        pendingDays: item.procurementDate
          ? diffDays(item.procurementDate, now)
          : 0,
        severity:
          item.resultStatus === ResultStatus.FAILED_REVIEW ||
          item.resultStatus === ResultStatus.FILE_REVISION_REQUIRED
            ? '高'
            : '低',
      }))
      .sort((left, right) => right.pendingDays - left.pendingDays)
      .slice(0, 5);

    const attachmentStats = await this.prisma.attachment.groupBy({
      by: ['attachmentType'],
      _count: {
        _all: true,
      },
      where: {
        procurementRound: where,
      },
    });

    const attachmentLookup = new Map(
      attachmentStats.map((item) => [item.attachmentType, item._count._all]),
    );
    const attachmentProgress = [
      { label: '采购文件', type: AttachmentType.TENDER_DOCUMENT },
      { label: '审查意见', type: AttachmentType.REVIEW_COMMENT },
      { label: '投标分析', type: AttachmentType.BID_ANALYSIS },
      { label: '结果附件', type: AttachmentType.AWARD_NOTICE },
    ].map((item) => ({
      label: item.label,
      rate:
        totalCount === 0
          ? 0
          : Math.round(
              ((attachmentLookup.get(item.type) ?? 0) / totalCount) * 100,
            ),
    }));

    // 供应商集中度（2026-11-17 用户裁定替换「风险项目预警」）：AWARDED 轮次按成交供应商
    // 文本聚合——Top 金额占比与 CR5（前五金额集中度），竞争充分性视角；无归属供应商不计。
    const supplierAmountTotal = rounds
      .filter(r => r.resultStatus === ResultStatus.AWARDED && r.awardedSupplierName?.trim())
      .reduce((s, r) => s + decimalToNumber(r.awardAmount), 0);
    const concentrationBySupplier = new Map<string, { count: number; amount: number; projects: Array<{ name: string; date: string; method: string; awardLabel: string; company: string }> }>();
    for (const r of rounds) {
      if (r.resultStatus !== ResultStatus.AWARDED || !r.awardedSupplierName?.trim()) continue;
      const key = r.awardedSupplierName.trim();
      const cur = concentrationBySupplier.get(key) ?? { count: 0, amount: 0, projects: [] };
      cur.count += 1;
      cur.amount += decimalToNumber(r.awardAmount);
      // 2026-12-17 全部公司视野：成交项目行标注所属公司（集团视角下部门无意义）
      cur.projects.push({ name: r.project.name, date: procurementDateLabel(r), method: r.procurementMethod ?? '未填', awardLabel: formatWan(decimalToNumber(r.awardAmount)), company: r.company?.name ?? r.companyName ?? '' });
      concentrationBySupplier.set(key, cur);
    }
    // ≥2 笔重复成交才入榜（2026-11-17 用户裁定：1 笔大单谈不上集中——单笔大户由节资榜承载）；
    // share/CR5 分母恒为全部成交金额，反映「复购集中度」
    const supplierConcentration = [...concentrationBySupplier.entries()]
      .map(([name, v]) => ({
        name,
        count: v.count,
        amount: v.amount,
        amountLabel: formatWan(v.amount),
        share: supplierAmountTotal > 0 ? Math.round((v.amount / supplierAmountTotal) * 100) : 0,
        projects: v.projects.slice(-8),
      }))
      .filter(x => x.count >= 2)
      .sort((a, b) => b.amount - a.amount)
      .slice(0, 8);
    const supplierCr5 = supplierAmountTotal > 0
      ? Math.round((supplierConcentration.slice(0, 5).reduce((s, x) => s + x.amount, 0) / supplierAmountTotal) * 100)
      : 0;

    // 采购方式效益（2026-11-17 用户裁定替换「未成交原因分析」）：各方式 AWARDED 轮次的
    // 预算/成交/节资率——哪种方式更省钱；节资口径同 summary（budget>=award 才计入差值）。
    const efficiencyByMethod = new Map<string, { count: number; budget: number; award: number }>();
    for (const r of rounds) {
      if (r.resultStatus !== ResultStatus.AWARDED) continue;
      const key = r.procurementMethod || '未填';
      const cur = efficiencyByMethod.get(key) ?? { count: 0, budget: 0, award: 0 };
      const b = decimalToNumber(r.budgetAmount), a = decimalToNumber(r.awardAmount);
      cur.count += 1;
      cur.budget += b; cur.award += a;
      efficiencyByMethod.set(key, cur);
    }
    const methodEfficiency = [...efficiencyByMethod.entries()]
      .map(([name, v]) => ({
        name,
        count: v.count,
        budgetLabel: formatWan(v.budget),
        awardLabel: formatWan(v.award),
        savingsRate: v.budget > 0 && v.award > 0 && v.budget >= v.award
          ? Math.round(((v.budget - v.award) / v.budget) * 1000) / 10
          : 0,
      }))
      .filter(x => x.count >= 2) // 单笔方式比率不稳，不入榜
      .sort((a, b) => b.savingsRate - a.savingsRate)
      .slice(0, 8);

    // 环比上期块（compare=true 才算）：等长前移窗口六指标，口径全部镜像主 summary
    let compareBlock:
      | {
          prevRange: { startDate: string; endDate: string } | null;
          summary: Record<string, number> | null;
        }
      | undefined = undefined;
    if (compare) {
      const prev = priorWindow(startDate, endDate);
      if (prev) {
        const prevRounds = await this.prisma.procurementRound.findMany({
          where: {
            ...companyFilter,
            procurementDate: { gte: startOfDay(prev.startDate), lte: endOfDay(prev.endDate) },
          },
          select: { resultStatus: true, budgetAmount: true, awardAmount: true },
        });
        const prevAwarded = prevRounds.filter((r) => r.resultStatus === ResultStatus.AWARDED);
        compareBlock = {
          prevRange: prev,
          summary: {
            totalCount: prevRounds.length,
            completedCount: prevAwarded.length,
            // 异常口径同主 summary：非 AWARDED 且非 PENDING（PENDING=在途不算异常）
            abnormalCount: prevRounds.filter(
              (r) => r.resultStatus !== ResultStatus.AWARDED && r.resultStatus !== ResultStatus.PENDING,
            ).length,
            awardedBudget: prevAwarded.reduce((s, r) => s + decimalToNumber(r.budgetAmount), 0),
            totalAward: prevRounds.reduce((s, r) => s + decimalToNumber(r.awardAmount), 0),
            // 节资口径同主 summary totalSavings：仅 AWARDED 且 budget>0、award>0、budget>=award 参与
            totalSavings: prevRounds.reduce((sum, r) => {
              const budget = decimalToNumber(r.budgetAmount);
              const award = decimalToNumber(r.awardAmount);
              if (
                r.resultStatus === ResultStatus.AWARDED &&
                budget > 0 &&
                award > 0 &&
                budget >= award
              ) {
                return sum + (budget - award);
              }
              return sum;
            }, 0),
          },
        };
      } else {
        compareBlock = { prevRange: null, summary: null };
      }
    }

    return {
      range: {
        startDate,
        endDate,
      },
      summary: {
        totalCount,
        completedCount,
        abnormalCount,
        totalBudget,
        totalBudgetLabel: formatWan(totalBudget),
        awardedBudget,
        awardedBudgetLabel: formatWan(awardedBudget),
        pendingBudget,
        pendingBudgetLabel: formatWan(pendingBudget),
        totalAward,
        totalAwardLabel: formatWan(totalAward),
        totalSavings,
        totalSavingsLabel: formatWan(totalSavings),
      },
      trendSeries,
      departmentStats,
      companyStats,
      methodStats,
      attachmentProgress,
      supplierStats,
      resultStats,
      nonAwardReasons,
      savingsRanking,
      companySavingsRanking,
      departmentSavingsRanking,
      companyComparison,
      riskProjects,
      supplierConcentration,
      supplierCr5,
      methodEfficiency,
      ...(compare ? { compare: compareBlock } : {}),
    };
  }

  /** :3011 公司龙虎榜行——区间内轮次按公司聚合（无归属不计排名）。
   *  简化口径（2026-10-23）：awardedCount=轮次数、abnormalCount=0——成交/异常细分需逐行
   *  过滤（groupBy 只能带一档 where），榜单主序由 awardAmount 驱动，两列 UI 标注「轮次」。 */
  async getCompanyRanking(startDate: string): Promise<{ rows: CompanyRankingRow[] }> {
    /* 口径收口（2026-11-04 审查）：① where 补 isRecycled:false（与 getDashboard 2026-10-28
     * 收口同口径）；② 节资改「仅已成交轮且预算/成交均为正、预算≥成交」——旧口径
     * max(Σ预算−Σ成交,0) 把 PENDING 在途轮（award=null 记 0）的预算全额虚增为「节资」，
     * 正是 getStats 2026-10-28 已修、龙虎榜漏修的同款错误 */
    const groups = await this.prisma.procurementRound.groupBy({
      by: ['companyId'],
      where: {
        isRecycled: false,
        procurementDate: { gte: startOfDay(startDate) },
        companyId: { not: null },
      },
      _count: { _all: true },
      _sum: { awardAmount: true, budgetAmount: true },
    });
    // 节资只能在「已成交」子集上算（AWARDED 且金额为正、预算≥成交）——groupBy 单档
    // where 不够，单独取一档聚合
    const awardedGroups = await this.prisma.procurementRound.groupBy({
      by: ['companyId'],
      where: {
        isRecycled: false,
        resultStatus: 'AWARDED',
        procurementDate: { gte: startOfDay(startDate) },
        companyId: { not: null },
        budgetAmount: { gt: 0 },
        awardAmount: { gt: 0 },
      },
      _sum: { awardAmount: true, budgetAmount: true },
    });
    const savingsOf = new Map(
      awardedGroups
        .filter((g) => g.companyId)
        .map((g) => [
          g.companyId!,
          Math.max(decimalToNumber(g._sum.budgetAmount) - decimalToNumber(g._sum.awardAmount), 0),
        ]),
    );
    const companies = await this.prisma.company.findMany({
      where: { id: { in: groups.map((g) => g.companyId!).filter(Boolean) } },
      select: { id: true, name: true },
    });
    const nameOf = new Map(companies.map((c) => [c.id, c.name]));
    const rows = groups
      .filter((g) => g.companyId)
      .map((g) => ({
        companyId: g.companyId!,
        companyName: nameOf.get(g.companyId!) ?? '未知公司',
        totalCount: g._count._all,
        awardedCount: g._count._all,
        awardAmount: decimalToNumber(g._sum.awardAmount),
        savings: savingsOf.get(g.companyId!) ?? 0,
        abnormalCount: 0,
      }))
      .sort((a, b) => b.awardAmount - a.awardAmount);
    return { rows };
  }

  /** :3011 公司龙虎榜视图——admin 全榜；leader/staff 本公司排位 + 集团均值。
   *  榜单天然跨公司（比的是全集团排位），不做公司过滤；range=month|year（缺省 month）。 */
  async getCompanyRankingView(user: { sub: string; role: string }, range?: string) {
    const effRange = range === 'year' ? 'year' : 'month';
    const now = new Date();
    const startDate =
      effRange === 'year'
        ? `${now.getFullYear()}-01-01`
        : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
    const { rows } = await this.getCompanyRanking(startDate);
    if (user.role === 'admin') {
      return { range: effRange, rows };
    }
    const me = await this.prisma.user.findUnique({
      where: { id: user.sub },
      select: { companyId: true },
    });
    const idx = me?.companyId ? rows.findIndex((r) => r.companyId === me.companyId) : -1;
    const avg = (pick: (r: CompanyRankingRow) => number) =>
      rows.length === 0
        ? 0
        : Math.round((rows.reduce((sum, r) => sum + pick(r), 0) / rows.length) * 10) / 10;
    return {
      range: effRange,
      self:
        idx >= 0
          ? {
              rank: idx + 1,
              companyName: rows[idx].companyName,
              awardAmount: rows[idx].awardAmount,
            }
          : null,
      groupAvg: { awardAmount: avg((r) => r.awardAmount), totalCount: avg((r) => r.totalCount) },
    };
  }

  /** :3011 数据总览首排——项目盘点（2026-11-19 用户裁定）。headline 归档项目=台账中的
   *  项目（全时段行数，终止留痕在内）；进行中=PMI ACTIVE、异常=PMI TERMINATED（用户
   *  定义：异常项目就是终止的项目）、总数=归档+进行中（不含异常项目）。
   *  带 startDate 时另附 flow 三窗流量（同比/环比子行）：归档=窗内 procurementDate
   *  轮次；进行中/异常=窗内 createdAt PMI——headline 是存量、flow 是窗内新增口径。 */
  private async projectFlowOf(companyFilter: CompanyWhere | undefined, startDate?: string, endDate?: string) {
    const range = startDate || endDate
      ? {
          ...(startDate ? { gte: startOfDay(startDate) } : {}),
          ...(endDate ? { lte: endOfDay(endDate) } : {}),
        }
      : undefined;
    const [archived, groups] = await Promise.all([
      this.prisma.procurementRound.count({
        where: { ...companyFilter, isRecycled: false, ...(range ? { procurementDate: range } : {}) },
      }),
      this.prisma.projectManagementItem.groupBy({
        by: ['status'],
        _count: { _all: true },
        where: { ...companyFilter, status: { not: 'RECYCLED' }, ...(range ? { createdAt: range } : {}) },
      }),
    ]);
    const by = new Map(groups.map((g) => [g.status, g._count._all]));
    const active = by.get('ACTIVE') ?? 0;
    return { archived, active, terminated: by.get('TERMINATED') ?? 0, total: archived + active };
  }

  async getProjectStatusCounts(companyFilter?: CompanyWhere, startDate?: string, endDate?: string) {
    startDate = validIsoDate(startDate);
    endDate = validIsoDate(endDate);
    const base = await this.projectFlowOf(companyFilter);
    if (!startDate) return { ...base, flow: null };
    /* 同比窗=整窗前移一年（无终点补今天后同样前移一年——否则同比窗跨进本年自身）；
     *  环比窗=priorWindow 紧邻等长前移（无上期为全 0） */
    const [cur, yoy] = await Promise.all([
      this.projectFlowOf(companyFilter, startDate, endDate),
      this.projectFlowOf(companyFilter, shiftYearIsoB(startDate), shiftYearIsoB(endDate ?? nowIsoB())),
    ]);
    const prevW = priorWindow(startDate, endDate);
    const prev = prevW ? await this.projectFlowOf(companyFilter, prevW.startDate, prevW.endDate) : { archived: 0, active: 0, terminated: 0, total: 0 };
    return { ...base, flow: { cur, yoy, prev } };
  }

  /** :3011 实时运行态势四 KPI（2026-11-19 用户裁定：标段生命周期盘点）。标前=确认开标前
   *  （DOWNLOAD/SUBMIT）；标中=已确认开标未完成开评标（OPENING/EVALUATING）；标后=完成
   *  开评标（ARCHIVED）；运行中=标前+标中。ABORTED（流标终态）不入任何桶。
   *  带 startDate 附 flow 三窗（同比/环比子行，createdAt=立项流口径），结构同项目盘点。 */
  /** 进展页模式过滤（2026-11-23 用户裁定：态势卡内容跟随板块选择器）——方式走 BidProject 自有列，
   *  部门/经办人/立项日期走 BidProject→PMI 关系（无 PMI 的标段在部门/经办人筛选下自然排除）。
   *  对象存在即切换语义：headline 四数也按窗计（首页模式不变——headline 存量、日期只进 flow）。 */
  private bidStageWhere(
    companyFilter: CompanyWhere | undefined,
    startDate?: string,
    endDate?: string,
    pmiFilter?: { procurementMethods?: string[]; departments?: string[]; createdBy?: string[] },
  ): Prisma.BidProjectWhereInput {
    const range = startDate || endDate
      ? {
          ...(startDate ? { gte: startOfDay(startDate) } : {}),
          ...(endDate ? { lte: endOfDay(endDate) } : {}),
        }
      : undefined;
    const where: Prisma.BidProjectWhereInput = { ...companyFilter };
    if (pmiFilter) {
      if (pmiFilter.procurementMethods?.length) where.procurementMethod = { in: pmiFilter.procurementMethods };
      const pmiWhere: Prisma.ProjectManagementItemWhereInput = {};
      if (pmiFilter.departments?.length) pmiWhere.requesterDepartment = { in: pmiFilter.departments };
      if (pmiFilter.createdBy?.length) pmiWhere.createdById = { in: pmiFilter.createdBy };
      if (range) pmiWhere.createdAt = range;
      if (Object.keys(pmiWhere).length) where.projectManagementItem = pmiWhere;
      return where;
    }
    if (range) where.createdAt = range;
    return where;
  }

  private async bidStageCountsOf(
    companyFilter: CompanyWhere | undefined,
    startDate?: string,
    endDate?: string,
    pmiFilter?: { procurementMethods?: string[]; departments?: string[]; createdBy?: string[] },
  ) {
    const rows = await this.prisma.bidProject.groupBy({
      by: ['stage'],
      _count: { _all: true },
      where: this.bidStageWhere(companyFilter, startDate, endDate, pmiFilter),
    });
    const n = (s: string) => rows.find((r) => r.stage === s)?._count._all ?? 0;
    const pre = n('DOWNLOAD') + n('SUBMIT');
    const inBid = n('OPENING') + n('EVALUATING');
    return { running: pre + inBid, pre, in: inBid, post: n('ARCHIVED') };
  }

  /** 实时态势四 KPI（首页模式：headline 存量快照，startDate 附 flow 三窗；进展页模式 pmiFilter：
   *  全部筛选走 PMI 关系，headline 亦按窗计——两模式共用本入口，首页调用方不传 pmiFilter）。 */
  async getBidStageStatus(
    companyFilter?: CompanyWhere,
    startDate?: string,
    endDate?: string,
    pmiFilter?: { procurementMethods?: string[]; departments?: string[]; createdBy?: string[] },
  ) {
    startDate = validIsoDate(startDate);
    endDate = validIsoDate(endDate);
    const base = pmiFilter
      ? await this.bidStageCountsOf(companyFilter, startDate, endDate, pmiFilter)
      : await this.bidStageCountsOf(companyFilter);
    if (!startDate) return { ...base, flow: null };
    const [cur, yoy] = await Promise.all([
      this.bidStageCountsOf(companyFilter, startDate, endDate, pmiFilter),
      this.bidStageCountsOf(companyFilter, shiftYearIsoB(startDate), shiftYearIsoB(endDate ?? nowIsoB()), pmiFilter),
    ]);
    const prevW = priorWindow(startDate, endDate);
    const prev = prevW ? await this.bidStageCountsOf(companyFilter, prevW.startDate, prevW.endDate, pmiFilter) : { running: 0, pre: 0, in: 0, post: 0 };
    return { ...base, flow: { cur, yoy, prev } };
  }

  /** :3011 实时态势 KPI 下方项目列表（2026-11-19 用户裁定）：桶内最新 N 项 + 复合状态行。
   *  规则：标后=中标单位·当前步骤；标前且 PMI 未到开标评标=当前步骤；标前且已到开标评标
   *  =已投 X/Y·专家 N；标中未到开标时间=时间·等待开标；已到时间未移交=时间·开标中；
   *  已移交（session 开标完成）未归档=时间·归档中。 */
  async getBidStageProjects(companyFilter: CompanyWhere | undefined, bucket: string = 'running', limit = 5) {
    const stageIn: BidStage[] =
      bucket === 'pre' ? ['DOWNLOAD', 'SUBMIT']
      : bucket === 'in' ? ['OPENING', 'EVALUATING']
      : bucket === 'post' ? ['ARCHIVED']
      : ['DOWNLOAD', 'SUBMIT', 'OPENING', 'EVALUATING'];
    const projects = await this.prisma.bidProject.findMany({
      where: { ...companyFilter, stage: { in: stageIn }, isExtractionOnly: false },
      orderBy: { createdAt: 'desc' },
      take: limit,
      include: {
        projectManagementItem: { select: { currentStage: true, awardedSupplier: true } },
        openingSession: { select: { status: true } },
        _count: { select: { suppliers: true } },
      },
    });
    const ids = projects.map((p) => p.id);
    type CountRow = { projectId: string; _count: { projectId: number } };
    const [subRows, expertRows] = (await Promise.all([
      ids.length
        ? this.prisma.supplierBidSubmission.groupBy({
            by: ['projectId'],
            where: { projectId: { in: ids }, status: 'submitted' },
            _count: { projectId: true },
          })
        : [],
      ids.length
        ? this.prisma.bidExpert.groupBy({
            by: ['projectId'],
            where: { projectId: { in: ids }, expertRole: '正选', invitationStatus: { not: 'declined' } },
            _count: { projectId: true },
          })
        : [],
    ])) as [CountRow[], CountRow[]];
    const subOf = new Map(subRows.map((r) => [r.projectId, r._count.projectId]));
    const expOf = new Map(expertRows.map((r) => [r.projectId, r._count.projectId]));
    const now = new Date();
    return {
      bucket,
      projects: projects.map((p) => ({
        id: p.id,
        /* 项目名规范（2026-11-19 用户裁定）：剥公告标题类型前缀——存量名曾带前缀入库 */
        name: stripAnnouncementTitlePrefix(p.name),
        status: this.bidStageRowStatus(p, subOf.get(p.id) ?? 0, expOf.get(p.id) ?? 0, now),
      })),
    };
  }

  /** 状态行解析（规则见 getBidStageProjects 注释）；openTime 显示 MM-DD HH:mm（恒北京时间——服务器可能 UTC） */
  private bidStageRowStatus(
    p: {
      stage: string;
      openTime: Date;
      projectManagementItem: { currentStage: string; awardedSupplier: string | null } | null;
      openingSession: { status: string } | null;
      _count: { suppliers: number };
    },
    submitted: number,
    experts: number,
    now: Date,
  ): string {
    const pmi = p.projectManagementItem;
    if (p.stage === 'ARCHIVED') {
      return `${pmi?.awardedSupplier || '—'} · ${STAGE_LABELS[pmi?.currentStage ?? ''] || '已归档'}`;
    }
    if (p.stage === 'DOWNLOAD' || p.stage === 'SUBMIT') {
      // 标前（确认开标未点击）：PMI 未推进到开标评标=当前步骤；已到开标评标=投递/专家计数
      const ord = PMI_STAGE_ORDER[pmi?.currentStage ?? ''] ?? 0;
      if (ord < PMI_STAGE_ORDER.BID_EVALUATION) {
        return STAGE_LABELS[pmi?.currentStage ?? ''] || pmi?.currentStage || '标前';
      }
      return `已投 ${submitted}/${p._count.suppliers} · 专家 ${experts}`;
    }
    // 标中（已点击确认开标）：未到时间=等待开标；已到未移交=开标中；已移交未归档=归档中
    // 时刻恒按北京时间显示（服务器可能 UTC）：+8h 后用 UTC 取值，与 timeline.service / bid.service 的既有写法一致
    const bj = new Date(p.openTime.getTime() + 8 * 3600_000);
    const t = `${String(bj.getUTCMonth() + 1).padStart(2, '0')}-${String(bj.getUTCDate()).padStart(2, '0')} ${String(bj.getUTCHours()).padStart(2, '0')}:${String(bj.getUTCMinutes()).padStart(2, '0')}`;
    if (now < p.openTime) return `${t} · 等待开标`;
    return p.openingSession?.status === '开标完成' ? `${t} · 归档中` : `${t} · 开标中`;
  }

  /** :3011 Tab 角标——异常/待处理/停滞三计数（与 getDashboard abnormalCount 同口径：
   *  异常=非 AWARDED 且非 PENDING；停滞=ACTIVE 项目【当前阶段】停留>30 天） */
  async getBadges(companyFilter?: CompanyWhere) {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    // 停滞旧口径数「全部非 COMPLETED 阶段行」——回收/归档项目与历史未完阶段全计入
    // （2026-10-26 实录：131 行显 99+）。规格口径=ACTIVE 项目 × currentStage 指针定位的
    // 当前阶段行；Prisma where 不能跨表比对列（stageKey = currentStage），ACTIVE 集
    // 本就小，两步查 + JS 配对（勿走 raw SQL——CompanyScope 盲区）
    const [abnormalCount, pendingCount, activeItems] = await Promise.all([
      this.prisma.procurementRound.count({
        where: { ...companyFilter, isRecycled: false, resultStatus: { notIn: ['AWARDED', 'PENDING'] } },
      }),
      this.prisma.procurementRound.count({
        where: { ...companyFilter, isRecycled: false, resultStatus: 'PENDING' },
      }),
      this.prisma.projectManagementItem.findMany({
        where: { status: 'ACTIVE', ...(companyFilter ?? {}) },
        select: { id: true, currentStage: true },
      }),
    ]);
    let stalledCount = 0;
    if (activeItems.length) {
      const stages = await this.prisma.projectManagementStage.findMany({
        where: {
          projectManagementItemId: { in: activeItems.map((it) => it.id) },
          updatedAt: { lt: thirtyDaysAgo },
        },
        select: { projectManagementItemId: true, stageKey: true },
      });
      const curByItem = new Map(activeItems.map((it) => [it.id, it.currentStage]));
      stalledCount = stages.filter((s) => s.stageKey === curByItem.get(s.projectManagementItemId)).length;
    }
    return { abnormalCount, pendingCount, stalledCount };
  }
}
