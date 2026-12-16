/* ============================================================================
   枚举值 → 中文标签映射
   用于工具生成的表格/数据，确保输出纯中文，不出现英文代码。
   ============================================================================ */
import {
  STAGE_LABEL as SHARED_STAGE_LABEL,
  SUPPLIER_STATUS_LABEL as SHARED_SUPPLIER_STATUS_LABEL,
  ANNOUNCEMENT_TYPE_LABELS,
  NOTIFICATION_LABEL,
  PROJECT_MANAGEMENT_STATUS_LABEL as SHARED_PMI_STATUS_LABEL,
  CONTRACT_STATUS_LABEL as SHARED_CONTRACT_STATUS_LABEL,
} from '@water-erp/shared';

export const PROCUREMENT_STATUS_LABEL: Record<string, string> = {
  DRAFT: '草稿',
  PENDING_REVIEW: '待审核',
  APPROVED: '已通过',
  REJECTED: '已驳回',
  BIDDING: '采购执行中', // 2026-11-03 采购口径：ProcurementProject 状态不称「招标中」
  CONTRACTED: '已签约',
  CLOSED: '已关闭',
};

/** 法定招标方式（2026-11-20 分列两行裁定）：「采购项目」口径=PMI 非招标两方式——
 *  global-overview 行拆分与 quickStats 计数共用本常量（单源，防两处口径漂移） */
export const TENDER_PROCUREMENT_METHODS = ['邀请招标', '公开招标'] as const;

/** PMI 项目状态——共享包单源，与工作台项目卡同一套名字 */
export const PMI_STATUS_LABEL: Record<string, string> = SHARED_PMI_STATUS_LABEL;

/** 投标项目阶段——共享包六名 */
export const STAGE_LABEL: Record<string, string> = SHARED_STAGE_LABEL;

/** 台账轮次结果状态（ResultStatus）——与 procurements.service getResultStatusLabel 同口径
 *  （2026-11-04 台账工具翻新：枚举标签唯一裸出面是卡片 rows，统一进 labels.ts） */
export const RESULT_STATUS_LABEL: Record<string, string> = {
  AWARDED: '已成交',
  FAILED_REVIEW: '资格审查未通过',
  FILE_REVISION_REQUIRED: '采购文件需修改',
  INVALID_RESPONSE: '未按要求响应',
  PENDING: '待处理',
  CANCELLED: '已取消',
};

/** 合同状态——共享包单源 */
export const CONTRACT_STATUS_LABEL: Record<string, string> = SHARED_CONTRACT_STATUS_LABEL;

/** 通知类型——共享包通知注册表派生。data 序列化进 LLM 前翻译，
 *  未收录键回退原值（t() 兜底不吞数据） */
export const NOTIFICATION_TYPE_LABEL: Record<string, string> = { ...NOTIFICATION_LABEL };

export const SUPPLIER_STATUS_LABEL: Record<string, string> = SHARED_SUPPLIER_STATUS_LABEL;

/** 「中标公告」这个名字 WIN_BID_NOTICE 与已退役的 PRE_WIN_NOTICE 共用（2026-09-09 拍板
 *  并入）——先拆出来再放最前，按标签反查（Object.entries 顺序）落在在用的键上。 */
const {
  WIN_BID_NOTICE: WIN_BID_NOTICE_LABEL,
  ...REST_ANNOUNCEMENT_TYPE_LABELS
} = ANNOUNCEMENT_TYPE_LABELS;

/** 公告类型——共享包单源。 */
export const ANNOUNCEMENT_TYPE_LABEL: Record<string, string> = {
  WIN_BID_NOTICE: WIN_BID_NOTICE_LABEL,
  ...REST_ANNOUNCEMENT_TYPE_LABELS,
};

/** 旧叫法与入口名 → 现行标签。标签改齐后模型仍可能沿用旧词（状态原叫「在办」，
 *  「回收站」是入口名），反查不到会被当成不过滤，答非所问。 */
const LABEL_SYNONYMS: Record<string, string> = { 在办: '进行中', 回收站: '已移除' };

export function keyOfLabel(map: Record<string, string>, input: string): string | undefined {
  const looked = LABEL_SYNONYMS[input] ?? input;
  if (looked in map) return looked;
  const exact = Object.entries(map).find(([, label]) => label === looked);
  if (exact) return exact[0];
  const partial = Object.entries(map).find(([, label]) => label.includes(looked) || looked.includes(label));
  return partial?.[0];
}

/** 通用翻译函数：未命中时回退为原值（避免吞数据）。 */
export function t(
  map: Record<string, string>,
  value: string | null | undefined,
): string {
  if (value === null || value === undefined || value === '') return '-';
  return map[value] ?? value;
}

/** 分布表行类型（含百分比） */
export interface DistRow {
  [key: string]: unknown;
}
