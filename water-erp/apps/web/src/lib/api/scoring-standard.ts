import { api } from '../api';
import type { ScoringStandardSnapshot } from '@water-erp/shared';

/** AI 结构化生成综合评分法评审标准（2026-12-01 一体化 spec Task 3 前端封装；
 *  2026-12-07 用户裁定融合：一个「AI生成评分标准」入口——编写内容为主，带 projectId 时
 *  后端读该轮「采购文件」附件（可指定 sourceAttachmentId）与编写内容综合生成，
 *  无文件仅按编写内容；documentType 缺省由 BP 采购方式推导）。
 *  失败由调用方 userFacingMessage 出中文说明（400 SCORING_AI_INVALID 文案来自后端）。 */
export function generateScoringStandard(
  payload: {
    documentType?: string;
    projectId?: string;
    sourceAttachmentId?: string;
    projectName?: string;
    procurementMethod?: string;
    procurementDemand?: string;
  },
  options?: RequestInit,
) {
  return api.post<ScoringStandardSnapshot>('/ai/scoring-standard-generate', payload, options);
}
