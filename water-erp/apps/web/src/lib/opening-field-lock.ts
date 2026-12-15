import type { BidStage } from './api/bid';

/** 开标后唱标字段配置不可再改的阶段（与后端 OPENING_FIELDS_LOCKED 同口径） */
export const OPENING_FIELD_LOCKED_STAGES: readonly BidStage[] = ['OPENING', 'EVALUATING', 'ARCHIVED'];

export const PAST_ROUND_READONLY_MESSAGE = '历史轮次只读——唱标字段配置仅供查看。';
export const STAGE_LOCKED_MESSAGE = '开标已开始，唱标字段配置已锁定（《招标投标法》开标程序确定性）';

export type OpeningFieldLockInput = {
  stage: BidStage;
  /** 已提交投标的供应商家数——首位供应商提交后配置锁定 */
  submittedBidCount?: number;
  /** 整卡只读：旧轮只读回看，或非创建人查看他人项目 */
  readOnly?: boolean;
  /**
   * 查看者只读提示（非创建人查看当前轮）。不传 = 旧轮回看，沿用历史轮次文案。
   * 传了但项目本身已锁定时，项目级锁定原因优先——那是不论谁来都改不了的原因，
   * 比「当前为只读视图」更能回答「为什么不能改」。
   */
  readOnlyMessage?: string;
};

export type OpeningFieldLockState = {
  /** 编辑器与写按钮是否禁用 */
  editLocked: boolean;
  /** 顶部提示条文案；可编辑时为 null */
  banner: string | null;
};

/** 唱标字段配置卡的锁定态与提示条出字（编辑禁用面与横幅同源） */
export function resolveOpeningFieldLock({
  stage,
  submittedBidCount,
  readOnly = false,
  readOnlyMessage,
}: OpeningFieldLockInput): OpeningFieldLockState {
  const stageLocked = OPENING_FIELD_LOCKED_STAGES.includes(stage);
  const submittedCount = submittedBidCount ?? 0;
  const submittedLocked = !stageLocked && submittedCount > 0;

  // 带了查看者提示 = 非创建人查看当前轮；没带 = 旧轮回看
  const viewerMessage = readOnly ? readOnlyMessage ?? '' : '';
  const pastRoundReadOnly = readOnly && !viewerMessage;

  let banner: string | null;
  if (pastRoundReadOnly) {
    banner = PAST_ROUND_READONLY_MESSAGE;
  } else if (stageLocked) {
    banner = STAGE_LOCKED_MESSAGE;
  } else if (submittedLocked) {
    banner = `已有 ${submittedCount} 家供应商提交投标，唱标字段配置已锁定`;
  } else if (viewerMessage) {
    banner = viewerMessage;
  } else {
    banner = null;
  }

  return { editLocked: readOnly || stageLocked || submittedLocked, banner };
}
