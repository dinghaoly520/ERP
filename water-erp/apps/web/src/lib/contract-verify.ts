/**
 * 合同校验（spec docs/superpowers/specs/2026-12-22-contract-verify-design.md §3）：结论形状与判定。
 *
 * 类型镜像接口 `project-management/contract-verify.util.ts` 的 ContractVerifyRecord——接口与门户同批部署，
 * 字段名两头一起改。这里只有类型与纯函数，不碰网络；接口封装在 lib/api/project-management.ts。
 *
 * 结论按轮隔离（流标重采后新轮没有旧轮结论）；合同步骤「标记本阶段完成」只认 confirmed（判定通过后确认写入）
 * 与 manual-passed（人工确认通过、带理由留痕）两种状态——与接口完成闸同口径。
 */

export type ContractVerifyStatus = 'verified-pass' | 'verified-fail' | 'confirmed' | 'manual-passed';

/** 三项判定：签字盖章终版 / 甲方=项目归属公司 / 乙方=中标人 */
export interface ContractVerifyChecks {
  signedSealedOk: boolean;
  partyAOk: boolean;
  partyBOk: boolean;
}

/** 模型对合同正本的判定与提取；从未校验、直接人工确认通过的结论里为 null */
export interface ContractVerifyLlmResult {
  signedSealed: boolean;
  signedSealedEvidence: string;
  partyA: string | null;
  partyB: string | null;
  contractNumber: string | null;
  contractAmount: number | null;
  paymentPerformance: string | null;
  /** 合同签订时间，接口已归一为 YYYY-MM-DD；识别乱码纠正不了为 null */
  contractSignDate: string | null;
}

/** 履约节点类型（合同履约 2026-12-25，spec 2026-12-25-contract-performance-design）：milestone 是归不上前三类的通用节点 */
export type ContractPerformanceProposalType = 'delivery' | 'payment' | 'acceptance' | 'milestone';

/** 合同校验顺带拆出的履约节点提案（镜像接口 contract-verify.util.ts 的 ContractPerformanceProposal）：
 *  经办在「合同履约」核对表核对后才生成台账节点；重新校验整体覆盖 */
export interface ContractPerformanceProposal {
  type: ContractPerformanceProposalType;
  /** 以合同原文为基底，≤120 字 */
  title: string;
  /** 绝对到期日 YYYY-MM-DD；换算不出为 null（无期限节点只做清单勾完成、不提醒） */
  dueDate: string | null;
  /** false = 相对期限的锚不明（如「验收合格后12个月」），日期留空交人工补；true 且无日期 = 真无期限 */
  anchorKnown: boolean;
  /** 原文依据片段，≤80 字 */
  evidence: string;
}

export type ContractPerformanceSplit = 'ok' | 'none' | 'failed';

export interface ContractVerifyRecord {
  status: ContractVerifyStatus;
  round: number;
  result: ContractVerifyLlmResult | null;
  checks: ContractVerifyChecks | null;
  /** 履约节点提案（2026-12-25）：拆分失败或无履约内容为 []——此时不出「合同履约」按钮、无完成闸。
   *  2026-12-25 之前的结论没有这两键，读到时当 [] / 'none' */
  performanceNodes?: ContractPerformanceProposal[];
  performanceSplit?: ContractPerformanceSplit;
  /** 期望值：甲方=项目归属公司、乙方=项目基本信息里的中标人 */
  expected: { partyA: string | null; partyB: string | null };
  masterAttachmentId: string | null;
  masterAttachmentName: string | null;
  verifiedAt: string | null;
  verifiedBy: string | null;
  verifiedByName: string | null;
  confirmedAt?: string | null;
  confirmedBy?: string | null;
  confirmedByName?: string | null;
  /** 确认写入时真正写进基本信息的字段名 */
  confirmedFields?: string[];
  manualPassReason?: string | null;
  manualPassedAt?: string | null;
  manualPassedBy?: string | null;
  manualPassedByName?: string | null;
}

/** 能通过合同步骤完成闸的状态 */
export const CONTRACT_VERIFY_PASSED_STATUS: readonly ContractVerifyStatus[] = ['confirmed', 'manual-passed'];

/** 结论是否已满足合同步骤的完成闸（面板镜像「标记本阶段完成」按钮的禁用条件） */
export function contractVerifyPassed(verdict: ContractVerifyRecord | null | undefined): boolean {
  return !!verdict && CONTRACT_VERIFY_PASSED_STATUS.includes(verdict.status);
}

/** 三项判定是否全过（判定通过）：以结论自带的 checks 为准；没有 checks 的按状态判 */
export function contractVerifyAllChecksPassed(verdict: ContractVerifyRecord | null | undefined): boolean {
  if (!verdict) return false;
  if (verdict.checks) return verdict.checks.signedSealedOk && verdict.checks.partyAOk && verdict.checks.partyBOk;
  return verdict.status === 'verified-pass' || verdict.status === 'confirmed';
}

export const CONTRACT_VERIFY_STATUS_LABEL: Record<ContractVerifyStatus, string> = {
  'verified-pass': '判定通过',
  'verified-fail': '判定未通过',
  'confirmed': '已确认写入',
  'manual-passed': '人工确认通过',
};

/** 确认写入的字段在基本信息里的中文名（与结论 confirmedFields 的键对得上） */
export const CONTRACT_VERIFY_FIELD_LABEL: Record<'contractNumber' | 'contractAmount' | 'paymentPerformance' | 'contractSignDate', string> = {
  contractNumber: '合同编号',
  contractAmount: '合同金额',
  paymentPerformance: '支付及履约内容',
  contractSignDate: '签订时间',
};

/** 人工确认通过理由上限（与接口 DTO 同值） */
export const CONTRACT_VERIFY_REASON_MAX = 200;

/**
 * 接口回的 ISO 时刻 → 北京墙上 YYYY-MM-DD（签订时间是 DateTime 列，按北京零点存；展示取日历日）。
 * 不能用 toISOString().slice(0, 10)：那是 UTC 日期，北京零点会早一天；也不能按浏览器时区取：别的时区会漂。
 * 空值或解析不了回空串。
 */
export function isoToYmd(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const bj = new Date(d.getTime() + 8 * 3600_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${bj.getUTCFullYear()}-${p(bj.getUTCMonth() + 1)}-${p(bj.getUTCDate())}`;
}

/** 弹窗里字段的可编辑形态：金额保留用户输入的原文（数字串原样送接口，由接口转数字），
 *  签订时间是 date 控件原文 YYYY-MM-DD（原样送接口）；空串=不写 */
export interface ContractVerifyFieldInput {
  contractNumber: string;
  contractAmount: string;
  paymentPerformance: string;
  contractSignDate: string;
}

export const EMPTY_CONTRACT_VERIFY_FIELDS: ContractVerifyFieldInput = {
  contractNumber: '',
  contractAmount: '',
  paymentPerformance: '',
  contractSignDate: '',
};

/** 从模型结果取字段的编辑初值（null→空串；金额去掉多余的 0） */
export function fieldsFromResult(result: ContractVerifyLlmResult | null | undefined): ContractVerifyFieldInput {
  if (!result) return { ...EMPTY_CONTRACT_VERIFY_FIELDS };
  return {
    contractNumber: result.contractNumber ?? '',
    contractAmount: result.contractAmount == null ? '' : String(result.contractAmount),
    paymentPerformance: result.paymentPerformance ?? '',
    contractSignDate: result.contractSignDate ?? '',
  };
}

/** 已确认写入后再入：字段显示项目基本信息里的现值（确认时用户可能改过模型提取的值） */
export function fieldsFromProject(project: {
  contractNumber?: string | null;
  contractAmount?: number | null;
  paymentPerformance?: string | null;
  contractSignDate?: string | null;
}): ContractVerifyFieldInput {
  return {
    contractNumber: project.contractNumber ?? '',
    contractAmount: project.contractAmount == null ? '' : String(project.contractAmount),
    paymentPerformance: project.paymentPerformance ?? '',
    contractSignDate: isoToYmd(project.contractSignDate),
  };
}

/** 金额栏校验：留空=不写；填了须为非负数字。合法回 null，不合法回一句提示 */
export function contractAmountInputError(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) return '合同金额须为不小于 0 的数字';
  return null;
}
