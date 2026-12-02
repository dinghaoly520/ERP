/**
 * 投递行状态在提交页上的说法（禅道 #136 评审遗留 136a）。
 * 撤回标书后再进提交页：右上角仍是绿色「已提交」，点「保存草稿」被拒、提示却说「标书已递交…（如需修改请先撤回）」。
 * 2026-12-02 用户裁定：已撤回的行不允许重新存草稿——撤回后改完直接重新投递。
 */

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
 * 已撤回时放在「保存草稿」原位置的说明：说清下一步怎么做、文字会自动保存。
 * 填写的文字由浏览器本地自动保存（换设备不在）；标书文件本来就要重新选。
 */
export const WITHDRAWN_BID_HINT =
  '标书已撤回。修改后直接点「正式提交标书」重新投递即可，无需另存草稿；填写的文字会自动保存在本浏览器。';
