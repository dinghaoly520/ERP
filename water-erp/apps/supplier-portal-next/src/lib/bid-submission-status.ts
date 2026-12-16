/**
 * 投递行状态在提交页上的说法（禅道 #136 评审遗留 136a）。
 * 撤回标书后再进提交页：右上角仍是绿色「已提交」，点「保存草稿」被拒、提示却说「标书已递交…（如需修改请先撤回）」。
 * 2026-12-02 用户裁定：已撤回的行不允许重新存草稿——撤回后改完直接重新投递。
 */

import { bidDocumentLabel, isLegalTenderMethod } from '@water-erp/shared';

/** 「标书信息」右上角的状态标签文字。没见过的状态照原样显示，不猜成「已提交」。 */
export function submissionStatusLabel(status: string | undefined): string {
  if (status === 'draft') return '草稿';
  if (status === 'withdrawn') return '已撤回';
  if (status === 'submitted') return '已提交';
  return status ?? '';
}

/** 操作栏要不要出「保存草稿」：只有已撤回的投递不出。 */
export function showSaveDraft(status: string | undefined): boolean {
  return status !== 'withdrawn';
}

/**
 * 已撤回时卡片上方的提示条：状态、下一步、文件提醒一句说完（用户要求精简，≤30 字）。
 * 说「重新填写」不说「修改」（2026-12-02 用户裁定）；按项目采购方式取词（2026-12-11 术语基线）。
 */
export function withdrawnBidHint(procurementMethod?: string | null): string {
  const doc = bidDocumentLabel(procurementMethod);
  const file = isLegalTenderMethod(procurementMethod) ? '标书文件' : '文件';
  return `${doc}已撤回，请重新填写并直接投递（${file}需重新选择）。`;
}
