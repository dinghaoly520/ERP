import { isLegalTenderMethod } from '@water-erp/shared';

/**
 * AI 分析报告的标题与文件登记名（术语基线第 2 节，2026-12-16）：报告不是法定文书，标题按界面口径随采购方式——
 * 招标项目（公开招标／邀请招标）「标书分析报告」，其余已知方式「响应文件分析报告」，拿不到采购方式按通称「投递文件分析报告」。
 * 文档标题与文件登记名只有这一处出字，别再各写一份。
 */
export function aiAnalysisReportTitle(procurementMethod: string | null | undefined): string {
  if (isLegalTenderMethod(procurementMethod)) return '标书分析报告';
  return procurementMethod ? '响应文件分析报告' : '投递文件分析报告';
}
