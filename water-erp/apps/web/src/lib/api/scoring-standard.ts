import { api } from '../api';
import type { ScoringStandardSnapshot } from '@water-erp/shared';

/** AI 结构化生成综合评分法评审标准（2026-12-01 一体化 spec Task 3 前端封装）。
 *  失败由调用方 userFacingMessage 出中文说明（400 SCORING_AI_INVALID 文案来自后端）。 */
export function generateScoringStandard(payload: {
  documentType: string;
  projectName?: string;
  procurementMethod?: string;
  procurementDemand?: string;
}) {
  return api.post<ScoringStandardSnapshot>('/ai/scoring-standard-generate', payload);
}
