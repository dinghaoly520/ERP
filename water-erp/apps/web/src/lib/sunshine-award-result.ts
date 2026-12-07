/**
 * 阳光采购平台中标结果（SCM0005）——中标通知书区块的配置与结果文案（2026-12-07）
 *
 * 中标结果不走公告发布向导：定标事实（标段/中标人/中标金额/信用代码）由系统解析、经办只读核对，
 * 经办只补「结果公示内容 / 发布人 / 是否对外发布公示」。纯函数，配置弹窗与开标确认面板共用。
 */

import type { SunshineAwardResultConfig, SunshineAwardResultRecord } from '@/lib/api/bid';

/** 文档字段长度：结果公示内容 String(5000)、发布人 String(100) */
export const SUNSHINE_RESULT_CONTENT_MAX = 5000;
export const SUNSHINE_ISSUE_USER_MAX = 100;

/** 万元金额去掉无意义的尾零（118.5 → 118.5；118.1234 → 118.1234） */
function formatWan(wan: number): string {
  return String(+wan.toFixed(4));
}

/** 结果公示内容默认稿（经办可改）：项目名 + 中标人 + 中标金额（万元） */
export function defaultSunshineResultContent(args: {
  packageName: string;
  supplierName: string;
  winningAmount: number | null;
}): string {
  const amount = args.winningAmount != null ? `，中标金额 ${formatWan(args.winningAmount)} 万元` : '';
  return `${args.packageName}已完成评标并确定中标人。中标人：${args.supplierName}${amount}。特此公示。`;
}

/** 按区块预填数据生成默认配置（发布人 = 当前登录人；供应商标识预填统一社会信用代码） */
export function defaultSunshineResultConfig(
  status: { packageName: string; winner: { supplierName: string; creditCode: string | null; winningAmount: number | null } | null },
  operatorName: string,
): SunshineAwardResultConfig {
  return {
    content: status.winner
      ? defaultSunshineResultContent({ ...status.winner, packageName: status.packageName })
      : '',
    issueUserName: operatorName,
    isPublicityPublish: 1,
    companyUnique: status.winner?.creditCode ?? '',
  };
}

/** 配置校验：返回第一条问题（null=通过）——弹窗内提示与推送前拦截共用 */
export function validateSunshineResultConfig(config: SunshineAwardResultConfig): string | null {
  if (!config.content.trim()) return '请填写结果公示内容';
  if (config.content.trim().length > SUNSHINE_RESULT_CONTENT_MAX) {
    return `结果公示内容不得超过 ${SUNSHINE_RESULT_CONTENT_MAX} 字`;
  }
  if (!config.issueUserName.trim()) return '请填写发布人';
  if (config.issueUserName.trim().length > SUNSHINE_ISSUE_USER_MAX) {
    return `发布人名称不得超过 ${SUNSHINE_ISSUE_USER_MAX} 字`;
  }
  if (!config.companyUnique.trim()) return '请填写供应商标识';
  return null;
}

/** 平台回执状态码 → 中文（文档：0 成功 / 1 格式 / 2 IP / 3 身份 / 4 主体缺失；-1 = 连接或本地原因）。
 *  平台一般带 message，此处只在没带时兜底 */
const PLATFORM_STATUS_LABEL: Record<number, string> = {
  [-1]: '连接平台失败',
  1: '报文格式有误',
  2: '来源地址未获平台许可',
  3: '身份标识无效',
  4: '招标基础信息未推送',
};

/** 推送留痕 → 区块一行文案（已推送 / 未推送 / 推送未成功 + 原因） */
export function describeSunshineResultRecord(record: SunshineAwardResultRecord): string {
  const first = record.results[0];
  if (record.ok) {
    const d = new Date(record.at);
    const time = Number.isNaN(d.getTime()) ? '' : ` ${d.toLocaleString('zh-CN', { hour12: false })}`;
    return `已推送至阳光采购平台${time}`;
  }
  const reason = first?.message || PLATFORM_STATUS_LABEL[first?.status] || '平台未接受';
  return record.skipped || record.blocked ? `未推送：${reason}` : `推送未成功：${reason}`;
}
