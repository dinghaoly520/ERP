import { Injectable } from '@nestjs/common';
import { DashboardService } from '../../dashboard/dashboard.service';
import { ProgressService, STAGE_LABELS } from '../../progress/progress.service';
import { AssistantTool, AssistantToolCtx, ToolResult } from './assistant-tool';
import { toolCompanyWhere } from './company-filter';

/** 领导驾驶舱（:3011）口径问答——与三页同源（本月口径 + 全量风险），公司口径随 ctx */
@Injectable()
export class CockpitTool implements AssistantTool {
  name = 'cockpit';
  description =
    '查询领导驾驶舱口径数据（本月 + 全量风险）。args: { action: "summary"|"risk"|"savings"|"stages", limit? }——summary=核心指标概览，risk=风险项目，savings=节资排行（limit=取前 N 条，默认 5；用户问"前几名"时传对应数量），stages=采购阶段分布。领导驾驶舱类问题优先用本工具。';

  constructor(
    private readonly dashboard: DashboardService,
    private readonly progress: ProgressService,
  ) {}

  async execute(args: Record<string, unknown> = {}, ctx?: AssistantToolCtx): Promise<ToolResult> {
    const where = toolCompanyWhere(ctx);
    const action = (args.action as string) || 'summary';
    const now = new Date();
    const monthStart = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;

    if (action === 'stages') {
      const stats = await this.progress.getProgressStats(undefined, undefined, where);
      return {
        success: true,
        cards: [{
          type: 'table',
          title: '采购阶段分布（进行中）',
          /* columns 必给（2026-11-04 审查 P0）：:3008/:3005 渲染端裸调 card.columns.filter
           * 无空守卫——cockpit 卡无 columns 即 React 崩溃（:3011 有 ?? [] 兜底独善） */
          columns: [
            { key: '阶段', label: '阶段' },
            { key: '项目数', label: '项目数' },
          ],
          // 出图声明（2026-11-03）：阶段分布→柱图，「哪个阶段最堵」图即答案
          viz: { kind: 'distribution', category: '阶段', value: '项目数' },
          rows: (stats.stageDistribution ?? []).map((d: { stageName?: string; stage: string; count: number }) => ({
            // STAGE_LABELS 优先：stageDistribution 运行时只有 {stage,count}，stageName 恒缺——
            // 不映射则中文表头卡里出 BID_EVALUATION 英文原键（fix round 1）；未收录键回退原键
            阶段: STAGE_LABELS[d.stage] ?? d.stageName ?? d.stage, 项目数: d.count,
          })),
        }],
      };
    }

    const data = await this.dashboard.getDashboard(monthStart, undefined, where);
    if (action === 'risk') {
      return {
        success: true,
        cards: [{
          type: 'table',
          title: `风险项目（${data.riskProjects?.length ?? 0} 项）`,
          columns: [
            { key: '项目', label: '项目' },
            { key: '滞留天数', label: '滞留天数' },
            { key: '原因', label: '原因' },
          ],
          rows: (data.riskProjects ?? []).map((r: { project: string; pendingDays: number; reason: string }) => ({
            项目: r.project, 滞留天数: r.pendingDays, 原因: r.reason,
          })),
        }],
      };
    }
    if (action === 'savings') {
      /* limit（2026-11-19 用户实录「问前三答四条」）：排行条数跟随提问数量——
         LLM 从问题里解析 N 传入；缺省 5、上限 10、下限 1 */
      const limit = Math.min(Math.max(Number(args.limit) || 5, 1), 10);
      return {
        success: true,
        cards: [{
          type: 'table',
          title: '节资率排行',
          // 出图声明（2026-11-03）：排行→横柱图。节资率/节约额展示列是格式化字符串
          // （"15%"/"30万"），viz 数值须走隐藏数值键「节资率数值」（number，columns
          // 定义表列故不显示）——裸引展示列会 NaN→0；unit（2026-11-19）：柱标与
          // 图注补单位，杜绝「18.1」裸数与表格「18.1%」两副面孔
          columns: [
            { key: '项目', label: '项目' },
            { key: '节资率', label: '节资率' },
            { key: '节约额', label: '节约额' },
          ],
          viz: { kind: 'ranking', category: '项目', value: '节资率数值', unit: '%' },
          rows: (data.savingsRanking ?? []).slice(0, limit).map((s: { project: string; savingsRate: number; savingsLabel: string }) => ({
            项目: s.project, 节资率: `${s.savingsRate}%`, 节约额: s.savingsLabel, 节资率数值: s.savingsRate,
          })),
        }],
      };
    }
    const s = data.summary;
    return {
      success: true,
      cards: [{
        type: 'metric',
        title: '本月驾驶舱概览',
        metrics: [
          { label: '采购轮次', value: String(s.totalCount) },
          { label: '已成交', value: String(s.completedCount) },
          { label: '异常', value: String(s.abnormalCount) },
          { label: '成交总额', value: s.totalAwardLabel },
          { label: '累计节资', value: s.totalSavingsLabel },
        ],
      }],
    };
  }
}
