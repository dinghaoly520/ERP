import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ProjectManagementStatus } from '@prisma/client';
import { AiService } from '../ai/ai.service';
import { readInsightCache, writeInsightCache } from '../common/company-data-fingerprint';
import type { CompanyWhere } from '../company/company-scope';

export interface ProjectWithCreator {
  id: string;
  title: string;
  projectName: string;
  requesterName: string;
  requesterDepartment: string;
  procurementMethod: string;
  currentStage: string;
  /** 当前采购轮次（流标再次采购 +1；DB 行全量展开已含） */
  currentRound: number | null;
  status: ProjectManagementStatus;
  budgetAmount: number;
  /** 预算金额文字形态（2026-12-02）：填文字（如「详见采购文件」）时原文（数值列=0）——展示/AI 上下文优先 */
  budgetAmountText?: string | null;
  createdAt: string;
  updatedAt: string;
  createdById: string | null;
  createdBy: {
    id: string;
    displayName: string;
    username: string;
  } | null;
  stages: Array<{
    stageKey: string;
    stageName: string;
    stageOrder: number;
    /** 所属轮次（流标再采分轮；null=存量视作 1） */
    round: number | null;
    status: string;
    completedAt: Date | null;
    /** 阶段附件数（2026-11-24 用户裁定）：需求/立项完成但 0 附件时，进度卡该步骤显白不显绿 */
    attachmentCount: number;
  }>;
}

export interface ProgressStats {
  totalActive: number;
  stageDistribution: Array<{
    stage: string;
    count: number;
  }>;
  projects: ProjectWithCreator[];
  // 新增：月度统计
  monthlyAdded: number;
  monthlyCompleted: number;
  recentlyActive: number;
  // 新增：效率指标
  avgDaysPerStage: number;
  totalCompleted: number;
  // 新增：历史对比
  lastMonthCompleted: number;
  lastMonthAdded: number;
}

/** 阶段键 → 中文标签（PMI 九阶段）：getAiInsights 原内联 stageNames 表提为模块级导出，
 *  供 cockpit 工具 stages 卡片与今日要报最堵阶段共用——卡片/文案不再出英文原键（fix round 1，2026-10-23）。
 *  键覆盖面以本表为准，未收录键由调用方 `?? d.stage` 兜底；扩表归终审裁定。 */
export const STAGE_LABELS: Record<string, string> = {
  PROCUREMENT_DEMAND: '采购需求',
  INITIATION: '采购立项',
  TENDER_DOCUMENT: '采购文件',
  SUPPLIER_INVITATION: '供应商邀请',
  PUBLIC_ANNOUNCEMENT: '采购公告公示',
  EXPERT_SELECTION: '专家抽取',
  BID_EVALUATION: '开标评标',
  AWARD_DECISION: '定标',
  CONTRACT: '合同',
  // 2026-11-03 补齐：PROJECT_WORKFLOW_STAGES 第 10 键（直接采购项目终段）——此前无映射，
  // cockpit 阶段卡漏英文原键、global_overview 误标「未设置」；「直接采购备案表」为
  // PM types/service 与 web progress-content 三处一致的既定词汇
  DIRECT_PURCHASE_FILING: '直接采购备案表',
};

// ── LLM 输出乱码清理 ──
// DeepSeek 偶发将个别汉字（如「购」）输出为 U+FFFD 替换字符，前端渲染即出现「�」乱码。
// 以下工具先剔除 U+FFFD 与孤立代理项，再按真实项目名回填被写坏的片段。

/** 剔除 U+FFFD 替换字符与孤立 UTF-16 代理项 */
function stripMoji(text: string): string {
  if (!text) return text;
  return text.replace(/�/g, '').replace(/[\uDC00-\uDFFF]/g, '');
}

/** 匹配空白与常见中英文标点（用于归一化比对，容忍标题中的「 — 」与正文「—」差异） */
const PUNCT_SPACE_RE = /[\s—–\-·、，。()（）【】《》"「」]/;

/** 归一化：剔除空白/标点，仅保留实质字符 */
function normalizeForMatch(s: string): string {
  return s.replace(/[\s—–\-·、，。()（）【】《》"「」]/g, '');
}

/** 最长公共子序列长度 */
function lcsLength(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0 || n === 0) return 0;
  let prev = new Array<number>(n + 1).fill(0);
  for (let i = 1; i <= m; i++) {
    const cur = new Array<number>(n + 1).fill(0);
    const ca = a[i - 1];
    for (let j = 1; j <= n; j++) {
      cur[j] = ca === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    prev = cur;
  }
  return prev[n];
}

/**
 * 在 message 中定位与 title 最接近的「脏」片段（个别字符缺失），返回原始字符区间 [start, end)。
 * 用 LCS 判相似度（≥ 标题长度 - 2），回溯对齐确定精确边界，避免误替换前后文。
 */
function locateTitleSpan(message: string, title: string): [number, number] | null {
  const normTitle = normalizeForMatch(title);
  if (normTitle.length < 4) return null;

  const rawIdx: number[] = [];
  let normMsg = '';
  for (let i = 0; i < message.length; i++) {
    if (!PUNCT_SPACE_RE.test(message[i])) {
      normMsg += message[i];
      rawIdx.push(i);
    }
  }

  const M = normTitle.length;
  const N = normMsg.length;
  if (M < 4 || N < M - 2) return null;

  const win = M + 3;
  for (let s = 0; s + M - 2 <= N; s++) {
    const e = Math.min(s + win, N);
    const subLen = e - s;
    // DP：normMsg[s..e) 与 normTitle 的 LCS
    const dp: number[][] = Array.from({ length: subLen + 1 }, () => new Array<number>(M + 1).fill(0));
    for (let i = 1; i <= subLen; i++) {
      const ca = normMsg[s + i - 1];
      for (let j = 1; j <= M; j++) {
        dp[i][j] = ca === normTitle[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
      }
    }
    if (dp[subLen][M] < M - 2) continue;

    // 回溯对齐，取匹配字符的起止位置（在 normMsg 内）
    let i = subLen;
    let j = M;
    let first = -1;
    let last = -1;
    while (i > 0 && j > 0) {
      if (normMsg[s + i - 1] === normTitle[j - 1]) {
        if (last === -1) last = s + i - 1;
        first = s + i - 1;
        i--;
        j--;
      } else if (dp[i - 1][j] >= dp[i][j - 1]) {
        i--;
      } else {
        j--;
      }
    }
    if (first < 0 || last < 0) continue;
    return [rawIdx[first], rawIdx[last] + 1];
  }
  return null;
}

/** 用真实项目名回填 LLM 文案中被写坏的标题片段（按长度降序，先修长标题避免部分匹配） */
function repairGarbledTitles(message: string, titles: string[]): string {
  let result = message;
  const unique = [...new Set(titles)]
    .filter((t) => t && normalizeForMatch(t).length >= 4)
    .sort((a, b) => normalizeForMatch(b).length - normalizeForMatch(a).length);

  for (const title of unique) {
    if (result.includes(title)) continue;
    const span = locateTitleSpan(result, title);
    if (span) {
      result = result.slice(0, span[0]) + title + result.slice(span[1]);
    }
  }
  return result;
}

/** 组合清理：剔除乱码 + 回填项目名 */
/** 洞察正文英文字段名清洗（2026-11-16 用户裁定：进度洞察禁英文字符串）：
 *  LLM 偶把输入 JSON 的键名（如 daysSinceUpdate）写进正文。先以占位符保护真实项目名
 *  （项目名是用户数据、其中的英文不清洗），再做专项改写与通用剥除，最后还原。 */
export function stripEnglishFieldLeaks(text: string, titles: string[]): string {
  const slots: string[] = [];
  let out = text;
  for (const t of titles) {
    if (!t) continue;
    out = out.split(t).join(`⟦T${slots.length}⟧`);
    slots.push(t);
  }
  out = out
    // 专项：daysSinceUpdate 为 0 → 今天有更新；为 N → N天未更新（保留数字语义）
    .replace(/daysSinceUpdate\s*(?:为|是|=)?\s*0(?!\d)/gi, '今天有更新')
    .replace(/daysSinceUpdate\s*(?:为|是|=)?\s*(\d+(?:\.\d+)?)/gi, '$1天未更新')
    // 通用：其余 4+ 位英数字段名/代码标识（camelCase/snake_case）直接剥除——
    // 字段名后跟「为/是/=」连接词时一并吃掉，避免残留「 为 0」残句
    .replace(/[a-zA-Z_][a-zA-Z0-9_]{3,}\s*(?:为|是|=)\s*/g, '')
    .replace(/[a-zA-Z_][a-zA-Z0-9_]{3,}/g, '')
    .replace(/ {2,}/g, ' '); // 剥除后的空位收敛
  for (let i = 0; i < slots.length; i++) out = out.split(`⟦T${i}⟧`).join(slots[i]);
  return out;
}

function sanitizeLlmText(text: string, titles: string[]): string {
  return repairGarbledTitles(stripMoji(stripEnglishFieldLeaks(text, titles)), titles);
}

@Injectable()
export class ProgressService {
  private readonly logger = new Logger(ProgressService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly aiService: AiService,
  ) {}

  async getProgressStats(
    userId?: string,
    stage?: string,
    companyFilter: CompanyWhere = {},
  ): Promise<ProgressStats> {
    const now = new Date();
    const startOfThisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const endOfLastMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

    const where: Record<string, unknown> = {
      status: ProjectManagementStatus.ACTIVE,
      ...companyFilter, // 公司隔离（2026-08-20）：非 admin 只统计本公司数据
    };

    if (userId) {
      where.createdById = userId;
    }

    if (stage) {
      where.currentStage = stage;
    }

    const projects = await this.prisma.projectManagementItem.findMany({
      where,
      include: {
        createdBy: {
          select: {
            id: true,
            displayName: true,
            username: true,
          },
        },
        stages: {
          orderBy: {
            stageOrder: 'asc',
          },
          // 附件计数（2026-11-24）：需求/立项完成但未传材料的显白判定依据
          include: { _count: { select: { attachments: true } } },
        },
      },
      orderBy: {
        updatedAt: 'desc',
      },
    });

    // Calculate stage distribution
    const stageMap = new Map<string, number>();
    for (const project of projects) {
      const currentStage = project.currentStage || '未设置';
      stageMap.set(currentStage, (stageMap.get(currentStage) || 0) + 1);
    }

    const stageDistribution = Array.from(stageMap.entries())
      .map(([stage, count]) => ({ stage, count }))
      .sort((a, b) => b.count - a.count);

    // Transform budget amount and map demandProject -> projectName
    const transformedProjects = projects.map((project) => ({
      ...project,
      projectName: project.demandProject || '',
      budgetAmount: project.budgetAmount ? Number(project.budgetAmount) : 0,
      createdAt: project.createdAt.toISOString(),
      updatedAt: project.updatedAt.toISOString(),
      // _count 收敛为 attachmentCount 平铺字段（Prisma 计数对象不出响应）
      stages: project.stages.map(({ _count, ...stage }) => ({
        ...stage,
        attachmentCount: _count?.attachments ?? 0,
      })),
    }));

    // 月度统计
    const monthlyAdded = await this.prisma.projectManagementItem.count({
      where: {
        createdAt: { gte: startOfThisMonth },
        ...companyFilter,
        ...(userId && { createdById: userId }),
      },
    });

    const monthlyCompleted = await this.prisma.projectManagementItem.count({
      where: {
        currentStage: 'CONTRACT',
        updatedAt: { gte: startOfThisMonth },
        ...companyFilter,
        ...(userId && { createdById: userId }),
      },
    });

    const recentlyActive = projects.filter(
      (p) => p.updatedAt >= sevenDaysAgo
    ).length;

    // 上月数据（用于对比）
    const lastMonthAdded = await this.prisma.projectManagementItem.count({
      where: {
        createdAt: { gte: startOfLastMonth, lt: endOfLastMonth },
        ...companyFilter,
        ...(userId && { createdById: userId }),
      },
    });

    const lastMonthCompleted = await this.prisma.projectManagementItem.count({
      where: {
        currentStage: 'CONTRACT',
        updatedAt: { gte: startOfLastMonth, lt: endOfLastMonth },
        ...companyFilter,
        ...(userId && { createdById: userId }),
      },
    });

    // 总完成数（用于计算健康度）
    const totalCompleted = await this.prisma.projectManagementItem.count({
      where: {
        currentStage: 'CONTRACT',
        // 2026-10-28 口径收口：同面板 monthlyAdded/monthlyCompleted 等兄弟计数均带公司视野，
        // 此前唯一裸全局——「累计完成」在 admin 选单公司/非 admin 视角下跨公司计数
        ...companyFilter,
        ...(userId && { createdById: userId }),
      },
    });

    const completedProjects = await this.prisma.projectManagementItem.findMany({
      where: {
        currentStage: 'CONTRACT',
        ...companyFilter,
        ...(userId && { createdById: userId }),
      },
      include: {
        stages: {
          where: { completedAt: { not: null } },
          orderBy: { stageOrder: 'asc' },
        },
      },
      take: 100,
    });

    let avgDaysPerStage = 0;
    if (completedProjects.length > 0) {
      const totalStageDays = completedProjects.reduce((sum, project) => {
        if (project.stages.length < 2) return sum;
        const firstStage = project.stages[0];
        const lastStage = project.stages[project.stages.length - 1];
        if (firstStage.completedAt && lastStage.completedAt) {
          const days = Math.floor(
            (lastStage.completedAt.getTime() - firstStage.completedAt.getTime()) /
              (1000 * 60 * 60 * 24)
          );
          return sum + Math.max(0, days);
        }
        return sum;
      }, 0);
      avgDaysPerStage = Math.round(
        totalStageDays / completedProjects.length / 8
      ); // 假设8个阶段
    }

    return {
      totalActive: projects.length,
      stageDistribution,
      projects: transformedProjects,
      monthlyAdded,
      monthlyCompleted,
      recentlyActive,
      avgDaysPerStage,
      totalCompleted,
      lastMonthCompleted,
      lastMonthAdded,
    };
  }

  /** :3011 未来关键节点——BidProject 截标/开标未来 N 天，含 PMI 关联名（公司口径） */
  async getUpcoming(days = 14, companyFilter?: CompanyWhere) {
    const now = new Date();
    const until = new Date(now.getTime() + days * 24 * 3600 * 1000);
    const rows = await this.prisma.bidProject.findMany({
      where: {
        ...companyFilter,
        OR: [
          { deadline: { gte: now, lte: until } },
          { openTime: { gte: now, lte: until } },
        ],
      },
      select: {
        id: true, name: true, deadline: true, openTime: true,
        projectManagementItem: { select: { title: true } },
      },
      orderBy: { openTime: 'asc' },
    });
    const byDay = new Map<string, Array<{ type: 'DEADLINE' | 'OPENING'; projectId: string; name: string; time: string }>>();
    for (const r of rows) {
      const displayName = r.projectManagementItem?.title || r.name;
      for (const [type, t] of [['OPENING', r.openTime], ['DEADLINE', r.deadline]] as const) {
        if (!t || t < now || t > until) continue;
        const date = t.toISOString().slice(0, 10);
        if (!byDay.has(date)) byDay.set(date, []);
        byDay.get(date)!.push({ type, projectId: r.id, name: displayName, time: t.toISOString() });
      }
    }
    return {
      days,
      items: Array.from(byDay.entries())
        .map(([date, events]) => ({ date, events: events.sort((a, b) => a.time.localeCompare(b.time)) }))
        .sort((a, b) => a.date.localeCompare(b.date)),
    };
  }

  /** 进度洞察服务端缓存命名空间（2026-11-10 用户裁定：同仪表盘综合分析——每公司视野
   *  存最新一份，数据指纹未变即时提取不重生成；多公司组合由前端提示手动分析） */
  private static readonly PROGRESS_INSIGHT_NS = 'progress-ai-insights-v2'; // v2（2026-11-16）：清洗器上线作废旧缓存（存量英文文案不续命）

  async getAiInsights(
    userId?: string,
    stage?: string,
    companyFilter: CompanyWhere = {},
    /** 显式公司视野（admin 选择器 all/单选/多选）——传入则生成成功后落缓存；
     *  非显式（普通账号本公司视角）不缓存，避免按登录人快照污染共享键 */
    cacheCompanyId?: string,
  ) {
    const stats = await this.getProgressStats(userId, stage, companyFilter);

    const stageNames = STAGE_LABELS;

    // 轮次口径（2026-10-26 流标再采适配，与 :3005 卡片/进展页同源）：进度只算当前轮
    // ——两轮平铺会把第 1 轮完成数灌进第 2 轮分母；阶段名优先取当前轮阶段行
    // （方式变更后新轮阶段名与首轮可能不同，如 招标文件→采购文件）
    const roundScoped = (p: (typeof stats.projects)[number]) => {
      const round = p.currentRound ?? 1;
      const roundStages = p.stages.filter((s) => (s.round ?? 1) === round);
      const effStages = roundStages.length > 0 ? roundStages : p.stages;
      const completed = effStages.filter((s) => s.status === 'COMPLETED').length;
      return {
        round,
        completed,
        total: effStages.length,
        percent: effStages.length > 0 ? Math.round((completed / effStages.length) * 100) : 0,
        scopedStage: roundStages.find((s) => s.stageKey === p.currentStage),
      };
    };

    const projectSummaries = stats.projects.map((p) => {
      const sc = roundScoped(p);
      const daysSinceUpdate = Math.max(
        0,
        Math.floor((Date.now() - new Date(p.updatedAt).getTime()) / (1000 * 60 * 60 * 24)),
      );
      const stageLabel =
        sc.scopedStage?.stageName ?? stageNames[p.currentStage] ?? p.currentStage ?? '未设置';

      return {
        // 键名中文化（2026-11-16）：英文键名会被 LLM 原样抄进正文（daysSinceUpdate 实录）
        标题: p.title,
        需求人: p.requesterName || p.createdBy?.displayName || '未登记',
        部门: p.requesterDepartment || '未设置',
        采购方式: p.procurementMethod || '未设置',
        当前阶段: sc.round > 1 ? `第 ${sc.round} 轮 · ${stageLabel}` : stageLabel,
        完成度: `${sc.percent}%`,
        // 预算文字形态（2026-12-02）：文字预算（如「详见采购文件」）原文进 AI 上下文
        预算: p.budgetAmountText?.trim() || (p.budgetAmount ? `${(p.budgetAmount / 10000).toFixed(1)}万` : '未设置'),
        最近更新: daysSinceUpdate === 0 ? '今天有更新' : `${daysSinceUpdate}天未更新`,
        已完成阶段数: sc.completed,
        总阶段数: sc.total,
      };
    });

    const totalBudget = stats.projects.reduce(
      (sum, p) => sum + (p.budgetAmount || 0),
      0,
    );
    const avgCompletion =
      stats.projects.length > 0
        ? Math.round(
            stats.projects.reduce((sum, p) => sum + roundScoped(p).percent, 0) / stats.projects.length,
          )
        : 0;

    const stalledProjects = stats.projects.filter((p) => {
      const days = Math.max(0, Math.floor((Date.now() - new Date(p.updatedAt).getTime()) / (1000 * 60 * 60 * 24)));
      return days > 7;
    }).length;

    const systemPrompt = `你是采购中心的进度分析顾问。基于当前项目数据，生成进度洞察分析。

请输出一个 JSON 对象，结构固定为：
{
  "overview": "综合态势判断，60-90字，一句话概括当前整体进度状况和关键风险",
  "insights": [
    {
      "type": "risk|bottleneck|budget|completion|rhythm",
      "message": "洞察内容，30-50字，必须包含具体数据",
      "urgency": "low|medium|high",
      "projectTitles": ["相关项目名称"],
      "stageFilter": "阶段筛选值（可选，如 PROCUREMENT_DEMAND）",
      "actionLabel": "操作按钮文字（可选）"
    }
  ]
}

【严格生成 5 条洞察，按以下优先级顺序生成】

1. risk（风险预警）— 最高优先级
   识别停滞超过7天的项目。必须列出具体项目名称和停滞天数。
   例："XX设备采购项目已停滞12天未更新，当前处于评标过程阶段。"（这不是建议，是事实陈述）
   urgency: 停滞>14天用 high，>7天用 medium。必须设 actionLabel。

2. bottleneck（瓶颈识别）— 高优先级
   识别项目最集中的阶段。必须说明该阶段具体有几个项目、叫什么名字。
   例："采购文件阶段当前聚集了3个项目（XX项目、YY项目、ZZ项目），占总数43%。"
   必须设 stageFilter 和 actionLabel。

3. budget（预算关注）— 中优先级
   识别预算金额最大的2-3个项目，说明金额和当前进度。
   例："预算最高的XX项目（85.6万）完成度仅25%，YY项目（62.3万）停滞9天。"
   必须列出具体项目名和金额。必须设 actionLabel。

4. completion（即将完成）— 低优先级
   识别完成度>=60%的具体项目。说明项目名称和完成度百分比。
   例："XX项目完成度已达87%（7/8阶段），YY项目完成度75%，均有望近期收尾。"
   必须设 actionLabel。

5. rhythm（节奏研判）— 收尾
   用数据说明近期更新情况。必须列出具体项目的更新时间。
   例："近3天仅XX项目和YY项目有更新，其余5个项目无动静，整体推进节奏偏缓。"
   不要给任何"建议标准化模板"之类的空泛建议，只陈述数据事实。

【严格禁止】
1. 禁止输出任何建议性内容，如"建议标准化模板"、"可提前准备"、"应加快进度"、"优化流程"等
2. 禁止编造数据中不存在的数字
3. 禁止输出空泛的套话，每条洞察必须包含至少一个具体项目名称
4. projectTitles 必须是数据中真实存在的项目名称
5. 不要重复 overview 中已说过的内容
6. 禁止正文出现任何英文字段名/代码标识（如 daysSinceUpdate）——更新情况一律中文表述（"今天有更新""N天未更新"）；数据中的字段已全部中文化，直接用中文键名指代

【规则】
1. 如果某个维度没有对应数据（如无停滞项目），跳过该维度，从剩余维度补充事实观察
2. overview 必须基于实际数字
3. 每条 message 只陈述数据事实，不给建议

【语言风格】
只陈述事实和数据，不做建议。专业简洁。`.trim();

    const userPrompt = JSON.stringify(
      {
        概况: {
          活跃项目总数: stats.totalActive,
          平均完成度: `${avgCompletion}%`,
          总预算: `${(totalBudget / 10000).toFixed(1)}万`,
          本月新增: stats.monthlyAdded,
          本月完成: stats.monthlyCompleted,
          近期有更新项目数: stats.recentlyActive,
          停滞项目数: stalledProjects,
        },
        阶段分布: stats.stageDistribution.map((s) => ({
          阶段: stageNames[s.stage] || s.stage,
          数量: s.count,
        })),
        项目列表: projectSummaries,
      },
      null,
      2,
    );

    // Try DeepSeek LLM first, fall back to data-driven if it fails
    const llmResult = await this.generateInsightsFromLLM(systemPrompt, userPrompt, stats, stageNames);
    if (llmResult && llmResult.insights.length > 0) {
      this.logger.log(`DeepSeek generated ${llmResult.insights.length} insights: ${llmResult.overview.substring(0, 50)}`);
      // LLM 结果落服务端缓存（数据驱动兜底不入库——质量降级不冻结共享缓存）
      if (cacheCompanyId) {
        await writeInsightCache(this.prisma, ProgressService.PROGRESS_INSIGHT_NS, cacheCompanyId, llmResult).catch(() => {});
      }
      return llmResult;
    }
    this.logger.log('DeepSeek unavailable, falling back to data-driven insights');
    return this.generateInsightsFromData(stats, stageNames);
  }

  /** 进度洞察缓存提取：指纹一致命中返回最新洞察；miss/stale → hit=false */
  async getProgressInsightCache(companyId = 'all') {
    return readInsightCache(this.prisma, ProgressService.PROGRESS_INSIGHT_NS, companyId);
  }

  private async generateInsightsFromLLM(
    systemPrompt: string,
    userPrompt: string,
    stats: ProgressStats,
    stageNames: Record<string, string>,
  ): Promise<{ overview: string; insights: ProgressAiInsight[] } | null> {
    try {
      const titleToIdMap = new Map(stats.projects.map((p) => [p.title, p.id]));
      const parsed = await this.aiService.chatJson<any>(systemPrompt, userPrompt, 0.4);

      if (!parsed || (!parsed.overview && (!Array.isArray(parsed.insights) || parsed.insights.length === 0))) {
        return null;
      }

      const resolveProjectIds = (titles: string[]): string[] => {
        const ids: string[] = [];
        for (const title of titles) {
          const exact = titleToIdMap.get(title);
          if (exact) { ids.push(exact); continue; }
          const normalized = title.trim().toLowerCase();
          for (const [realTitle, id] of titleToIdMap) {
            if (realTitle.trim().toLowerCase().includes(normalized) || normalized.includes(realTitle.trim().toLowerCase())) {
              ids.push(id); break;
            }
          }
        }
        return ids;
      };

      // 真实项目名清单，用于回填 LLM 偶发的 U+FFFD 乱码（如「直接采�公告」→「直接采购公告」）
      const realTitles = [...titleToIdMap.keys()];

      return {
        overview: sanitizeLlmText(parsed.overview ?? '', realTitles),
        insights: Array.isArray(parsed.insights)
          ? parsed.insights.map((item: any, idx: number) => ({
              id: `ai-insight-${idx}`,
              type: item.type ?? 'observation',
              message: sanitizeLlmText(item.message ?? '', realTitles),
              urgency: (['low', 'medium', 'high'].includes(item.urgency ?? '') ? item.urgency : 'low') as 'low' | 'medium' | 'high',
              relatedProjectIds: resolveProjectIds(item.projectTitles ?? []),
              relatedStageKey: item.stageFilter ?? null,
              actionLabel: item.actionLabel ?? null,
            }))
          : [],
      };
    } catch (err) {
      this.logger.warn(`AI insights LLM call failed: ${(err as Error).message}`);
      return null;
    }
  }

  private generateInsightsFromData(
    stats: ProgressStats,
    stageNames: Record<string, string>,
  ): { overview: string; insights: ProgressAiInsight[] } {
    const projects = stats.projects;
    const insights: ProgressAiInsight[] = [];

    // Calculate stats
    const total = projects.length;
    const avgCompletion = total > 0
      ? Math.round(projects.reduce((sum, p) => {
          const c = p.stages.filter(s => s.status === 'COMPLETED').length;
          return sum + (p.stages.length > 0 ? (c / p.stages.length) * 100 : 0);
        }, 0) / total)
      : 0;

    const totalBudget = projects.reduce((sum, p) => sum + (p.budgetAmount || 0), 0);

    // Stalled projects (>7 days)
    const stalled = projects.filter(p => {
      const days = Math.max(0, Math.floor((Date.now() - new Date(p.updatedAt).getTime()) / (1000 * 60 * 60 * 24)));
      return days > 7;
    });
    const criticalStalled = stalled.filter(p => {
      const days = Math.max(0, Math.floor((Date.now() - new Date(p.updatedAt).getTime()) / (1000 * 60 * 60 * 24)));
      return days > 14;
    });

    // Stage concentration
    const stageCounts = new Map<string, { count: number; projects: typeof projects }>();
    for (const p of projects) {
      const stage = stageNames[p.currentStage] || p.currentStage || '未设置';
      if (!stageCounts.has(stage)) stageCounts.set(stage, { count: 0, projects: [] });
      const entry = stageCounts.get(stage)!;
      entry.count++;
      entry.projects.push(p);
    }
    const topStage = [...stageCounts.entries()].sort((a, b) => b[1].count - a[1].count)[0];

    // Top budget projects
    const byBudget = [...projects].sort((a, b) => (b.budgetAmount || 0) - (a.budgetAmount || 0));
    const topBudget = byBudget.slice(0, 3);

    // Near completion (>=60%)
    const nearComplete = projects.filter(p => {
      const c = p.stages.filter(s => s.status === 'COMPLETED').length;
      return p.stages.length > 0 && (c / p.stages.length) >= 0.6;
    });

    // Recently updated (last 3 days)
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    const recentUpdates = projects.filter(p => new Date(p.updatedAt) >= threeDaysAgo);

    // Overview
    const overview = `${total}个进行中项目，整体平均完成度${avgCompletion}%，预算总额${(totalBudget/10000).toFixed(1)}万。${stalled.length > 0 ? `${stalled.length}个项目停滞超7天需关注。` : '暂无停滞项目。'}${topStage ? `当前最密集阶段为"${topStage[0]}"（${topStage[1].count}个项目）。` : ''}`;

    // 1. Risk insights
    if (criticalStalled.length > 0) {
      insights.push({
        id: 'data-risk-critical',
        type: 'risk',
        message: `${criticalStalled.map(p => {
          const days = Math.max(0, Math.floor((Date.now() - new Date(p.updatedAt).getTime()) / (1000 * 60 * 60 * 24)));
          return `"${p.title}"已停滞${days}天`;
        }).join('、')}，当前处于${stageNames[criticalStalled[0].currentStage] || criticalStalled[0].currentStage}阶段。`,
        urgency: 'high',
        relatedProjectIds: criticalStalled.map(p => p.id),
        relatedStageKey: null,
        actionLabel: '查看详情',
      });
    } else if (stalled.length > 0) {
      insights.push({
        id: 'data-risk-stalled',
        type: 'risk',
        message: `${stalled.map(p => {
          const days = Math.max(0, Math.floor((Date.now() - new Date(p.updatedAt).getTime()) / (1000 * 60 * 60 * 24)));
          return `"${p.title}"停滞${days}天`;
        }).join('、')}。`,
        urgency: 'medium',
        relatedProjectIds: stalled.map(p => p.id),
        relatedStageKey: null,
        actionLabel: '查看详情',
      });
    } else {
      insights.push({
        id: 'data-risk-none',
        type: 'risk',
        message: `全部${total}个项目均在7天内有更新，无停滞风险。`,
        urgency: 'low',
        relatedProjectIds: [],
        relatedStageKey: null,
        actionLabel: null,
      });
    }

    // 2. Bottleneck
    if (topStage && topStage[1].count >= 2) {
      const names = topStage[1].projects.map(p => `"${p.title}"`).join('、');
      insights.push({
        id: 'data-bottleneck',
        type: 'bottleneck',
        message: `"${topStage[0]}"阶段聚集${topStage[1].count}个项目（${names}），占总数${Math.round((topStage[1].count/total)*100)}%。`,
        urgency: topStage[1].count >= total * 0.4 ? 'high' : 'medium',
        relatedProjectIds: topStage[1].projects.map(p => p.id),
        relatedStageKey: projects.find(p => stageNames[p.currentStage] === topStage[0])?.currentStage ?? null,
        actionLabel: '按阶段筛选',
      });
    }

    // 3. Budget
    if (topBudget.length > 0 && topBudget[0].budgetAmount) {
      const biggest = topBudget[0];
      const c2 = biggest.stages.filter(s => s.status === 'COMPLETED').length;
      const pct2 = biggest.stages.length > 0 ? Math.round((c2 / biggest.stages.length) * 100) : 0;
      insights.push({
        id: 'data-budget',
        type: 'budget',
        message: `预算最高项目"${biggest.title}"（${((biggest.budgetAmount||0)/10000).toFixed(1)}万）完成度${pct2}%，${topBudget.slice(1).map(p => `"${p.title}"（${((p.budgetAmount||0)/10000).toFixed(1)}万）`).join('、')}紧随其后。`,
        urgency: 'low',
        relatedProjectIds: topBudget.map(p => p.id),
        relatedStageKey: null,
        actionLabel: '查看预算项目',
      });
    }

    // 4. Completion
    if (nearComplete.length > 0) {
      const names = nearComplete.map(p => {
        const c2 = p.stages.filter(s => s.status === 'COMPLETED').length;
        const pct2 = p.stages.length > 0 ? Math.round((c2 / p.stages.length) * 100) : 0;
        return `"${p.title}"完成度${pct2}%`;
      }).join('、');
      insights.push({
        id: 'data-completion',
        type: 'completion',
        message: `${names}，均有望近期收尾。`,
        urgency: 'low',
        relatedProjectIds: nearComplete.map(p => p.id),
        relatedStageKey: null,
        actionLabel: '查看临近完成',
      });
    }

    // 5. Rhythm
    if (recentUpdates.length > 0) {
      const names = recentUpdates.map(p => `"${p.title}"`).join('、');
      const idle = total - recentUpdates.length;
      insights.push({
        id: 'data-rhythm',
        type: 'rhythm',
        message: `近3天${recentUpdates.length}个项目有更新（${names}）${idle > 0 ? `，${idle}个项目无动静` : ''}，整体推进节奏${idle > total/2 ? '偏缓' : '正常'}。`,
        urgency: idle > total * 0.5 ? 'medium' : 'low',
        relatedProjectIds: recentUpdates.map(p => p.id),
        relatedStageKey: null,
        actionLabel: null,
      });
    }

    return { overview, insights };
  }
}

export interface ProgressAiInsight {
  id: string;
  type: string;
  message: string;
  urgency: 'low' | 'medium' | 'high';
  relatedProjectIds: string[];
  relatedStageKey: string | null;
  actionLabel: string | null;
}
