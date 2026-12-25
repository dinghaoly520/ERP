/**
 * 合同校验（spec docs/superpowers/specs/2026-12-22-contract-verify-design.md）：校验结论的形状、
 * 存储键、单位名比对与模型输出的收敛——纯函数与类型，不依赖 Nest/Prisma，服务层与单测共用。
 *
 * 结论（下称 verdict）落 SystemConfig 键 `pmi:contract-verify:<pmiId>:r<round>`（json 字符串），
 * 按轮隔离：流标重采后新轮没有旧轮结论，须重新校验。完成闸只认 `confirmed`（判定通过后确认写入）
 * 与 `manual-passed`（人工确认通过，带理由留痕）两种状态。
 *
 * 2026-12-25 合同履约（spec docs/superpowers/specs/2026-12-25-contract-performance-design.md）：校验顺带
 * 把合同里的履约义务拆成逐条节点提案（`performanceNodes`），存进同一份结论；经办在「合同履约」核对表
 * 核对后才生成台账节点。拆分失败只降级（`performanceSplit:'failed'`），不影响三项判定。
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
  /** 合同签订时间，已归一为 YYYY-MM-DD；识别乱码纠正不了为 null（不存脏串） */
  contractSignDate: string | null;
}

/** 履约节点类型：AI 归类优先 delivery/payment/acceptance，归不上的（培训、质保、保险等）落 milestone */
export type ContractPerformanceProposalType = 'delivery' | 'payment' | 'acceptance' | 'milestone';

/** ok=拆出了节点；none=合同没有履约内容（或模型回了空集）；failed=拆分失败（三项判定不受影响） */
export type ContractPerformanceSplit = 'ok' | 'none' | 'failed';

/** AI 从合同正本拆出的一条履约义务节点提案——存校验结论，经办核对后才生成台账节点（不直接落库） */
export interface ContractPerformanceProposal {
  type: ContractPerformanceProposalType;
  /** 以合同原文为基底，≤120 字 */
  title: string;
  /** 绝对到期日 YYYY-MM-DD；换算不出为 null（无期限节点只做清单勾完成、不提醒） */
  dueDate: string | null;
  /** false = 相对期限的锚不明（如「验收合格后12个月」）或签订时间缺失算不出——日期留空交人工补 */
  anchorKnown: boolean;
  /** 原文依据片段，≤80 字 */
  evidence: string;
}

export interface ContractPerformanceSplitResult {
  nodes: ContractPerformanceProposal[];
  split: ContractPerformanceSplit;
}

/** 提案条数上限：一份合同的履约义务到不了这个数，超出只会是模型失控输出（结论是 SystemConfig 里的一段 json） */
export const PERFORMANCE_NODES_MAX = 100;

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
  /** 履约节点提案（2026-12-25）；拆分失败、无履约内容、人工确认通过（没有模型判定）都是 [] */
  performanceNodes: ContractPerformanceProposal[];
  /** 拆分结果三态；2026-12-25 之前的结论没有这两键，读取时兜底 [] / 'none'（无按钮、无闸） */
  performanceSplit: ContractPerformanceSplit;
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

/** 签订年份的合理区间：区间外的「年份」都是乱码或模型编造 */
const SIGN_YEAR_MIN = 2000;
const SIGN_YEAR_MAX = 2100;

/** YYYY-MM-DD 且是真实日历日（2026-02-30、2026-13-01 都不行） */
export function isRealCalendarDate(ymd: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** 年月日三个数字拼成 YYYY-MM-DD；月日越界或不是真实日历日回 null */
function toCalendarYmd(y: number, mo: number, d: number): string | null {
  if (y < SIGN_YEAR_MIN || y > SIGN_YEAR_MAX) return null;
  const ymd = `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return isRealCalendarDate(ymd) ? ymd : null;
}

/** 识别件里数字位的常见错字（按字形相近纠正）：O/D/Q→0，l/I/|/i→1，Z→2，S→5，B→8，G/b→6，g/q→9 */
const OCR_DIGIT_FIX: Record<string, string> = {
  O: '0', o: '0', D: '0', Q: '0', l: '1', I: '1', '|': '1', i: '1', '!': '1',
  Z: '2', z: '2', S: '5', s: '5', B: '8', G: '6', b: '6', 'g': '9', q: '9',
};

/** 只对数字位做错字纠正；纠不出（映射后仍有非数字）回 null */
function fixOcrDigits(token: string): number | null {
  const digits = [...token].map((ch) => (/\d/.test(ch) ? ch : OCR_DIGIT_FIX[ch] ?? 'x')).join('');
  return /^\d+$/.test(digits) ? Number(digits) : null;
}

/** 严格写法的数字位（纯数字）与宽松写法的数字位（允许识别错字）；两侧不得紧挨字母数字，防从编号里截半截 */
const STRICT_DATE = String.raw`(\d{4})(?:年(\d{1,2})月(\d{1,2})日|[-/.](\d{1,2})[-/.](\d{1,2})(?!\d))`;
const LOOSE_DIGIT = String.raw`[0-9OoDQlI|i!ZzSsBbGg]`;
const LOOSE_DATE = `(${LOOSE_DIGIT}{4})(?:年(${LOOSE_DIGIT}{1,2})月(${LOOSE_DIGIT}{1,2})日|[-/.](${LOOSE_DIGIT}{1,2})[-/.](${LOOSE_DIGIT}{1,2})(?![0-9A-Za-z]))`;

/**
 * 模型给的签订时间 → YYYY-MM-DD（2026-12-22 用户裁定：不许脏串入库）。
 * 认「2026年4月2日」「2026-04-02」「2026/4/2」「2026.04.02」四种写法，前后带别的字（「签订日期：…」）也认；
 * 数字位上的识别错字按字形纠正（「2o26年4月2日」→ 2026-04-02）。年份不是四位、纠正后仍有非数字、
 * 月日越界、年份落在 2000–2100 之外，一律按纠正不了回 null——「7ob年4月2日」年份只剩三位，就是 null。
 */
export function normalizeContractSignDate(raw: unknown): string | null {
  if (raw == null) return null;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw.toISOString().slice(0, 10);
  if (typeof raw !== 'string') return null;
  const text = toHalfWidth(raw).replace(/\s+/g, '');
  if (!text) return null;
  const boundary = String.raw`(?:^|[^0-9A-Za-z])`;
  const strict = new RegExp(`${boundary}${STRICT_DATE}`).exec(text);
  if (strict) {
    // 中文写法占 2、3 组，分隔符写法占 4、5 组
    const [y, mo, d] = strict[2] != null ? [strict[1], strict[2], strict[3]] : [strict[1], strict[4], strict[5]];
    return toCalendarYmd(Number(y), Number(mo), Number(d));
  }
  const loose = new RegExp(`${boundary}${LOOSE_DATE}`).exec(text);
  if (!loose) return null;
  const fix3 = (a: string, b: string, c: string) => {
    const y = fixOcrDigits(a);
    const mo = fixOcrDigits(b);
    const d = fixOcrDigits(c);
    return y == null || mo == null || d == null ? null : toCalendarYmd(y, mo, d);
  };
  return loose[2] != null ? fix3(loose[1], loose[2], loose[3]) : fix3(loose[1], loose[4], loose[5]);
}

/**
 * YYYY-MM-DD → 北京零点时刻（PMI.contractSignDate 是 DateTime 列；按 +08 构造，与变更弹窗
 * localInputToIso 的纯日期口径一致——裸 YYYY-MM-DD 交给 Prisma 会按 UTC 午夜落，差 8 小时）。
 */
export function contractSignDateToDate(ymd: string): Date {
  return new Date(`${ymd}T00:00:00+08:00`);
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
    contractSignDate: normalizeContractSignDate(r.contractSignDate),
  };
}

/** 节点类型归类：中文或英文写法都认（大小写、首尾空白不限）；其余与缺失一律 milestone */
function performanceProposalType(value: unknown): ContractPerformanceProposalType {
  const t = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (t === 'delivery' || t === '交付') return 'delivery';
  if (t === 'payment' || t === '付款') return 'payment';
  if (t === 'acceptance' || t === '验收') return 'acceptance';
  return 'milestone';
}

/** 「签订后 N 天」的天数：非负有限数（数字或数字串，取整）；更长的时间只可能是编造，按没有处理 */
const PERFORMANCE_MAX_DAYS = 3650;

function performanceDays(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : Number.NaN;
  if (!Number.isFinite(n) || n < 0 || n > PERFORMANCE_MAX_DAYS) return null;
  return Math.floor(n);
}

/** YYYY-MM-DD 加 N 天：按年月日分量做纯日历运算（UTC 分量只是载体，与宿主时区、夏令时无关——
 *  `new Date('YYYY-MM-DD')` 按 UTC 午夜解析，在 UTC 以西的宿主上取本地日期会差一天）；越出 2000–2100 回 null */
function addDaysToYmd(ymd: string, days: number): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return null;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return toCalendarYmd(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

/**
 * 单条提案的收敛。期限的取法按优先级：① 模型给了绝对日期且是真实日历日 → 直接用；② 模型没明说锚不明
 * （anchorKnown:false）、给了「签订后 N 天」、签订时间已知 → 以签订时间为锚换算；③ 其余留空。
 * anchorKnown：换算出了日期即 true（模型明说 false 除外）；没有日期时只有「模型明说 true 且根本没给期限」
 * 才算 true（无期限节点不是待补），其余 false——宁可多高亮一行交人工补，不把算不出的日期藏起来。
 * 没有可核对的内容（title 去空白后为空）的条目整条丢弃，回 null。
 */
function coercePerformanceProposal(entry: Record<string, unknown>, signDate: string | null): ContractPerformanceProposal | null {
  const title = asText(entry.title, 120);
  if (!title) return null;
  const anchorFlag = typeof entry.anchorKnown === 'boolean' ? entry.anchorKnown : null;
  let dueDate = normalizeContractSignDate(entry.dueDate);
  if (!dueDate && anchorFlag !== false) {
    const days = performanceDays(entry.dueInDays);
    if (days != null && signDate) dueDate = addDaysToYmd(signDate, days);
  }
  const wantsDeadline =
    (entry.dueInDays != null && entry.dueInDays !== '') || (entry.dueDate != null && entry.dueDate !== '');
  const anchorKnown = dueDate != null ? anchorFlag !== false : anchorFlag === true && !wantsDeadline;
  return {
    type: performanceProposalType(entry.type),
    title,
    dueDate,
    anchorKnown,
    evidence: asText(entry.evidence, 80) ?? '',
  };
}

/**
 * 模型拆分输出的收敛（合同履约 2026-12-25）：条目形如
 * `{type, title, dueInDays?, dueDate?, anchorKnown?, evidence?}`；按提示词回的是 `{"nodes":[…]}`，裸数组也认。
 * `signDate` 是判定出的合同签订时间（YYYY-MM-DD），作相对期限的锚；为 null 或不是真实日历日时一律算不出日期。
 * 非数组或空集 → `none`（无履约内容）；数组但一条都收敛不出 → `failed`（模型没按格式回）。
 */
export function coercePerformanceNodes(raw: unknown, signDate: string | null): ContractPerformanceSplitResult {
  const list: unknown = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { nodes?: unknown }).nodes)
      ? (raw as { nodes: unknown[] }).nodes
      : null;
  if (!Array.isArray(list) || list.length === 0) return { nodes: [], split: 'none' };
  const anchor = signDate && isRealCalendarDate(signDate) ? signDate : null;
  const nodes: ContractPerformanceProposal[] = [];
  for (const item of list) {
    const node =
      item && typeof item === 'object' && !Array.isArray(item) ? coercePerformanceProposal(item as Record<string, unknown>, anchor) : null;
    if (node) nodes.push(node);
  }
  if (nodes.length === 0) return { nodes: [], split: 'failed' };
  return { nodes: nodes.slice(0, PERFORMANCE_NODES_MAX), split: 'ok' };
}

/** 三态合法值（读结论时兜底用） */
const PERFORMANCE_SPLIT_VALUES: readonly ContractPerformanceSplit[] = ['ok', 'none', 'failed'];

/** 从 SystemConfig 的 json 字符串读结论：没有、损坏、形状不对（缺 status）一律按「没有结论」回 null；
 *  2026-12-25 之前的结论没有履约两键，读到时兜底 `performanceNodes:[] / performanceSplit:'none'`（无按钮、无闸） */
export function parseContractVerifyRecord(value: string | null | undefined): ContractVerifyRecord | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const rec = parsed as Partial<ContractVerifyRecord>;
    if (typeof rec.status !== 'string' || !rec.status || typeof rec.round !== 'number') return null;
    return {
      ...rec,
      performanceNodes: Array.isArray(rec.performanceNodes) ? rec.performanceNodes : [],
      performanceSplit: PERFORMANCE_SPLIT_VALUES.includes(rec.performanceSplit as ContractPerformanceSplit)
        ? (rec.performanceSplit as ContractPerformanceSplit)
        : 'none',
    } as ContractVerifyRecord;
  } catch {
    return null;
  }
}

/** 确认写入的字段归一结果（可序列化：签订时间是 YYYY-MM-DD 字符串，写库时再按 contractSignDateToDate 转 Date） */
export type ConfirmFields = {
  contractNumber?: string;
  contractAmount?: number;
  paymentPerformance?: string;
  contractSignDate?: string;
};

/** 确认写入的四字段归一：只留传了且非空的；金额须为非负有限数；文本按既有写入口径截长；
 *  签订时间只认 YYYY-MM-DD 的真实日历日（DTO 已按同一规则拦 400，这里兜底不合法的不写） */
export function normalizeConfirmFields(dto: {
  contractNumber?: string | null;
  contractAmount?: number | null;
  paymentPerformance?: string | null;
  contractSignDate?: string | null;
}): ConfirmFields {
  const out: ConfirmFields = {};
  const no = asText(dto.contractNumber, 64);
  if (no) out.contractNumber = no;
  const amount = asAmount(dto.contractAmount);
  if (amount != null) out.contractAmount = amount;
  const pp = asText(dto.paymentPerformance, 800);
  if (pp) out.paymentPerformance = pp;
  const signDate = asText(dto.contractSignDate, 10);
  if (signDate && isRealCalendarDate(signDate)) out.contractSignDate = signDate;
  return out;
}

/** 归一后的字段 → PMI 写库形态：签订时间字符串换成北京零点 Date（DateTime 列），其余原样 */
export function confirmFieldsToPmiData(fields: ConfirmFields): Record<string, string | number | Date> {
  const { contractSignDate, ...rest } = fields;
  return contractSignDate ? { ...rest, contractSignDate: contractSignDateToDate(contractSignDate) } : { ...rest };
}
