import { toApiError } from '@water-erp/client';
import { apiFetch } from './api-fetch';
const API_BASE = '/api';

export type DashboardData = {
  range: {
    startDate: string | null;
    endDate: string | null;
  };
  summary: {
    totalCount: number;
    completedCount: number;
    abnormalCount: number;
    totalBudget: number;
    totalBudgetLabel: string;
    awardedBudget: number;
    awardedBudgetLabel: string;
    pendingBudget: number;
    pendingBudgetLabel: string;
    totalAward: number;
    totalAwardLabel: string;
    totalSavings: number;
    totalSavingsLabel: string;
  };
  trendSeries: Array<{
    date: string;
    label: string;
    count: number;
    amount: number;
    /** 立项节点数（按项目立项日落桶） */
    initiated: number;
    /** 归档节点数（已成交轮次按完成时点落桶） */
    archived: number;
    /** 在执行净值（累计立项 − 累计归档） */
    active: number;
    /** 桶内节资率（%，2026-11-19 趋势图新增）：仅口径内 AWARDED 轮；无口径内成交轮为 null（断线不内插） */
    savingsRate: number | null;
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
  }>;
  departmentStats: Array<{
    name: string;
    amount: number;
    amountLabel: string;
    completedRate: number;
    topMethod: string;
    /** 2026-12-17 下钻全量：台账轮次总数与在办项目（完成率分母补计口径同步带出清单）；
     *  在办行 stage=PMI 阶段键（当前所在步骤），标签按共享包 PMI_STAGE_LABEL 映射 */
    projectCount: number;
    activeCount: number;
    activeProjects: Array<{ name: string; date: string; method: string; stage: string; budgetLabel: string }>;
    projects: Array<{
      name: string;
      date: string;
      method: string;
      budgetLabel: string;
      awardLabel: string;
      status: string;
    }>;
  }>;
  methodStats: Array<{
    name: string;
    count: number;
    amount: number;
    amountLabel: string;
    share: number;
    projects: Array<{
      name: string;
      date: string;
      department: string;
      company: string;
      budgetLabel: string;
      awardLabel: string;
      status: string;
    }>;
  }>;
  /** 公司维度统计（全部公司视野下替代部门维度——2026-11-17 用户裁定：视角迁移）；
   *  下钻全量与在办清单 2026-12-17 起同 departmentStats */
  companyStats: Array<{
    name: string;
    amount: number;
    amountLabel: string;
    completedRate: number;
    topMethod: string;
    projectCount: number;
    activeCount: number;
    activeProjects: Array<{ name: string; date: string; method: string; stage: string; budgetLabel: string }>;
    projects: Array<{
      name: string; date: string; method: string; budgetLabel: string; awardLabel: string; status: string;
    }>;
  }>;
  attachmentProgress: Array<{
    label: string;
    rate: number;
  }>;
  supplierStats: Array<{
    name: string;
    participatedCount: number;
    winCount: number;
    awardAmount: number;
    awardAmountLabel: string;
    hitRate: number;
    topMethod: string;
    topDepartment: string;
    tags: string[];
    recentProcurements: Array<{
      project: string;
      date: string;
      method: string;
      department: string;
      budgetLabel: string;
      result: string;
    }>;
    winProjects: Array<{
      project: string;
      date: string;
      method: string;
      department: string;
      awardAmountLabel: string;
    }>;
  }>;
  resultStats: Array<{
    label: string;
    count: number;
    amount: number;
    amountLabel: string;
    accent: string;
  }>;
  /** 供应商集中度（2026-11-17 替换风险项目预警）：Top 成交供应商金额占比 + CR5；
   *  projects[].company 2026-12-17 全部公司视野标注所属公司 */
  supplierConcentration: Array<{ name: string; count: number; amount: number; amountLabel: string; share: number; projects: Array<{ name: string; date: string; method: string; awardLabel: string; company: string }> }>;
  supplierCr5: number;
  /** 采购方式效益（2026-11-17 替换未成交原因分析）：各方式节资率（≥2 笔） */
  methodEfficiency: Array<{ name: string; count: number; budgetLabel: string; awardLabel: string; savingsRate: number }>;
  nonAwardReasons: Array<{
    label: string;
    count: number;
    detail: string;
    projects: Array<{
      name: string;
      date: string;
      department: string;
      budgetLabel: string;
      reason: string;
    }>;
  }>;
  savingsRanking: Array<{
    project: string;
    department: string;
    /** 所属公司（2026-12-17 全部公司视野替代部门标注） */
    company: string;
    controlAmount: number;
    awardAmount: number;
    savings: number;
    savingsRate: number;
    controlAmountLabel: string;
    awardAmountLabel: string;
    savingsLabel: string;
    method: string;
    date: string;
    projectCode: string | null;
    awardedSupplierName: string | null;
    participantCount: number;
  }>;
  riskProjects: Array<{
    project: string;
    department: string;
    reason: string;
    pendingDays: number;
    severity: string;
  }>;
};

export async function fetchDashboardData(
  startDate?: string,
  endDate?: string,
  companyId?: string, // 仅 admin 生效：公司选择器
): Promise<DashboardData> {
  const params = new URLSearchParams();
  if (startDate) params.set('startDate', startDate);
  if (endDate) params.set('endDate', endDate);
  if (companyId && companyId !== 'all') params.set('companyId', companyId);

  const url = `${API_BASE}/dashboard${params.toString() ? `?${params.toString()}` : ''}`;

  const response = await apiFetch(url, { credentials: 'include' });
  if (!response.ok) {
    throw await toApiError(response, '加载仪表盘数据失败');
  }

  return response.json();
}