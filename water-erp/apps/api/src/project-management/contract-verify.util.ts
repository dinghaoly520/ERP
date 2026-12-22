/**
 * 合同校验（spec docs/superpowers/specs/2026-12-22-contract-verify-design.md）：校验结论的形状、
 * 存储键、单位名比对与模型输出的收敛——纯函数与类型，不依赖 Nest/Prisma，服务层与单测共用。
 *
 * 结论（下称 verdict）落 SystemConfig 键 `pmi:contract-verify:<pmiId>:r<round>`（json 字符串），
 * 按轮隔离：流标重采后新轮没有旧轮结论，须重新校验。完成闸只认 `confirmed`（判定通过后确认写入）
 * 与 `manual-passed`（人工确认通过，带理由留痕）两种状态。
 */

export type ContractVerifyStatus = 'verified-pass' | 'verified-fail' | 'confirmed' | 'manual-passed';

/** 能通过合同步骤完成闸的状态 */
export const CONTRACT_VERIFY_PASSED_STATUS: readonly ContractVerifyStatus[] = ['confirmed', 'manual-passed'];

export interface ContractVerifyChecks {
  signedSealedOk: boolean;
  /** 红戳检测（2026-12-22）：true/false=检出/未检出；undefined=未检测（非 PDF/服务不可用） */
  sealDetected?: boolean;
  sealEvidence?: string;
  partyAOk: boolean;
  partyBOk: boolean;
}

/** 模型对合同正本的判定与提取（§2.1：单次判定的输出形状） */
export interface ContractVerifyLlmResult {
  signedSealed: boolean;
  signedSealedEvidence: string;
  partyA: string | null;
  partyB: string | null;
  contractNumber: string | null;
  contractAmount: number | null;
  paymentPerformance: string | null;
}

export interface ContractVerifyRecord {
  status: ContractVerifyStatus;
  round: number;
  /** 模型判定原文；从未校验、直接人工确认通过时为 null */
  result: ContractVerifyLlmResult | null;
  /** 三项判定；同上为 null */
  checks: ContractVerifyChecks | null;
  /** 期望值对照：甲方=项目归属公司、乙方=中标人（项目基本信息里的值） */
  expected: { partyA: string | null; partyB: string | null };
  masterAttachmentId: string | null;
  masterAttachmentName: string | null;
  verifiedAt: string | null;
  verifiedBy: string | null;
  verifiedByName: string | null;
  confirmedAt?: string | null;
  confirmedBy?: string | null;
  confirmedByName?: string | null;
  /** 确认写入时真正写进基本信息的字段 */
  confirmedFields?: string[];
  manualPassReason?: string | null;
  manualPassedAt?: string | null;
  manualPassedBy?: string | null;
  manualPassedByName?: string | null;
}

export function contractVerifyKey(pmiId: string, round: number): string {
  return `pmi:contract-verify:${pmiId}:r${round}`;
}

/** 三项全过才是判定通过 */
export function allChecksPassed(checks: ContractVerifyChecks): boolean {
  return checks.signedSealedOk && checks.partyAOk && checks.partyBOk;
}

/**
 * 剥全半角括号及其中的注记（嵌套的由内向外逐层剥）：
 * 「四川省水利发展集团有限公司（集团本部）」→「四川省水利发展集团有限公司」；
 * 括号不配对的残片原样保留（不替用户猜哪半个是多余的）。
 */
export function stripBracketNotes(name: string): string {
  let s = name;
  let prev = '';
  while (prev !== s) {
    prev = s;
    s = s.replace(/（[^（）]*）/g, '').replace(/\([^()]*\)/g, '');
  }
  return s;
}

/** 全角字母、数字与符号 → 半角（U+FF01–U+FF5E 整体减 0xFEE0；全角空格 U+3000 单独处理） */
function toHalfWidth(s: string): string {
  return s
    .replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, ' ');
}

/**
 * 单位名归一（比对前）：剥括号注记 → 全角转半角 → 去全部空白（识别件常在字间插空格、换行，
 * 单位名里不存在有意义的空白）→ 去首尾标点。空值回空串。
 */
export function normalizePartyName(name: string | null | undefined): string {
  if (name == null) return '';
  return toHalfWidth(stripBracketNotes(String(name)))
    .replace(/\s+/g, '')
    .replace(/^[\s。；;，,、．.:：]+/, '')
    .replace(/[\s。；;，,、．.]+$/, '');
}

/** 多名切分：顿号、逗号（全半角）、分号、斜杠分隔的多个单位名；单字残片不算名字 */
export function splitPartyNames(name: string | null | undefined): string[] {
  return normalizePartyName(name)
    .split(/[、，,;；/／]/)
    .map((s) => s.replace(/^[\s.．]+/, '').replace(/[\s.．]+$/, ''))
    .filter((s) => s.length >= 2);
}

/**
 * 单位名核对：实取名与期望名任一方向含对方整名即过——期望是多名（顿号分隔，如联合体/多家中标）
 * 或实取是多名时，任一名字对上即过。任一侧归一后没有名字（项目未登记期望值、模型没取到）
 * 一律不过：核对无从做起不能算通过，这类情形走人工确认并写明理由。
 */
export function partyNameMatches(actual: string | null | undefined, expected: string | null | undefined): boolean {
  const acts = splitPartyNames(actual);
  const exps = splitPartyNames(expected);
  if (acts.length === 0 || exps.length === 0) return false;
  return exps.some((e) => acts.some((a) => a.includes(e) || e.includes(a)));
}

/** 三项判定：签字盖章看模型结论；甲方对项目归属公司、乙方对中标人 */
export function buildContractVerifyChecks(
  result: Pick<ContractVerifyLlmResult, 'signedSealed' | 'partyA' | 'partyB'>,
  expected: { partyA: string | null; partyB: string | null },
): ContractVerifyChecks {
  return {
    signedSealedOk: result.signedSealed === true,
    partyAOk: partyNameMatches(result.partyA, expected.partyA),
    partyBOk: partyNameMatches(result.partyB, expected.partyB),
  };
}

function asText(value: unknown, max: number): string | null {
  if (value == null) return null;
  const s = String(typeof value === 'string' ? value : Array.isArray(value) ? value.join('\n') : value).trim();
  return s ? s.slice(0, max) : null;
}

/** 金额：数字直接用；字符串去掉「元、¥、逗号」等非数字字符后转数——一个数字都没有的串（如 "abc"）
 *  不能落成 Number('')=0，按没取到回 null；非有限数或为负回 null */
function asAmount(value: unknown): number | null {
  if (value == null || value === '') return null;
  let n: number;
  if (typeof value === 'number') {
    n = value;
  } else {
    const digits = String(value).replace(/[^\d.\-]/g, '');
    if (!/\d/.test(digits)) return null;
    n = Number(digits);
  }
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** 模型对「是否签字盖章」的肯定写法：布尔真、「true/是/yes」、数字 1 */
function asSignedSealed(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value === 'string') return ['true', '是', 'yes', 'y'].includes(value.trim().toLowerCase());
  return false;
}

/**
 * 模型输出的收敛：不是对象回 null（由调用方按服务异常处理，可重试）；字段缺失或类型不对按「没取到」
 * 处理——签字盖章缺失按未通过（宁可判不过、交人工确认，不替模型补「是」），金额非有限数或为负回 null。
 */
export function coerceContractVerifyLlmResult(raw: unknown): ContractVerifyLlmResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  return {
    signedSealed: asSignedSealed(r.signedSealed),
    signedSealedEvidence: asText(r.signedSealedEvidence, 500) ?? '',
    partyA: asText(r.partyA, 120),
    partyB: asText(r.partyB, 200),
    contractNumber: asText(r.contractNumber, 64),
    contractAmount: asAmount(r.contractAmount),
    paymentPerformance: asText(r.paymentPerformance, 800),
  };
}

/** 从 SystemConfig 的 json 字符串读结论：没有、损坏、形状不对（缺 status）一律按「没有结论」回 null */
export function parseContractVerifyRecord(value: string | null | undefined): ContractVerifyRecord | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const rec = parsed as Partial<ContractVerifyRecord>;
    if (typeof rec.status !== 'string' || !rec.status || typeof rec.round !== 'number') return null;
    return rec as ContractVerifyRecord;
  } catch {
    return null;
  }
}

/** 确认写入的三字段归一：只留传了且非空的；金额须为非负有限数；文本按既有写入口径截长 */
export function normalizeConfirmFields(dto: {
  contractNumber?: string | null;
  contractAmount?: number | null;
  paymentPerformance?: string | null;
}): { contractNumber?: string; contractAmount?: number; paymentPerformance?: string } {
  const out: { contractNumber?: string; contractAmount?: number; paymentPerformance?: string } = {};
  const no = asText(dto.contractNumber, 64);
  if (no) out.contractNumber = no;
  const amount = asAmount(dto.contractAmount);
  if (amount != null) out.contractAmount = amount;
  const pp = asText(dto.paymentPerformance, 800);
  if (pp) out.paymentPerformance = pp;
  return out;
}
