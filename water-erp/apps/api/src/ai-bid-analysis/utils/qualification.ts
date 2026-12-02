// apps/api/src/ai-bid-analysis/utils/qualification.ts
// 资格/风险判定的纯函数：把「资质一致性冲突」+「★实质性条款未响应」+「审查项判不通过」+「concordance 计数」
// 四个输入合并成统一的资格结论。从 bidder.processor 抽出以便单测覆盖各组合。
// 结论只往一个方向走（审查项判不通过 → 资格不通过），不反过来改审查项（2026-12-02 用户裁定）。
/** 资格、响应两类里出「通过 / 不通过」结论的类别 */
export const GATE_CATEGORIES: ReadonlySet<string> = new Set(['QUALIFICATION', 'RESPONSIVE']);

/**
 * 审查项（符合性审查）：资格、响应两类里满分为 0、只出结论不出分的评分项（评分提示词第 5 条）。
 * 同一类里有分值的评分项（如「类似业绩每个得 2 分」）只打分，它的结论不参与资格判定。
 */
export function isReviewItem(item: { category: string; maxScore?: unknown }): boolean {
  return GATE_CATEGORIES.has(item.category) && !(Number(item.maxScore ?? 0) > 0);
}

/** 一个被判不通过的审查项 */
export interface GateFailure {
  category: string;
  name: string;
  reason?: string | null;
}

export interface QualificationInput {
  /** 资质字段是否存在一致性冲突（concordance.checks 中 qualification=conflict） */
  qualConflict: boolean;
  /** 评分阶段产出的 ★实质性条款响应汇总；缺失视为无未响应 */
  starredResponse?: { allMet?: boolean; unmet?: string[] } | null;
  concordanceConflictCount: number;
  concordanceWarningCount: number;
  /** 审查项（资格、响应两类里满分为 0 的）里判不通过的（2026-12-02）；待核对不算 */
  gateFailures?: ReadonlyArray<GateFailure> | null;
}

export interface QualificationDecision {
  qualificationStatus: '通过' | '不通过' | '待审查';
  riskLevel: 'high' | 'medium' | 'low';
  /** 写入 overallComment 的自动附注；既没有未响应★条款、也没有审查项判不通过时为 null */
  autoNote: string | null;
}

/**
 * 资格结论是各条结论的汇总，只往一个方向走：审查项判不通过 → 资格不通过。
 * 门没过时不反过来改审查项的结论（2026-12-02 用户裁定）——每一条照实显示自己的结论，
 * 不然比对「满足」「待核对」的条目也会因为别的条目没过而被写成不通过。
 */
export function resolveQualification(input: QualificationInput): QualificationDecision {
  const unmet = input.starredResponse?.unmet ?? [];
  const hasUnmetStar = unmet.length > 0;
  const gateFailures = input.gateFailures ?? [];
  // 两道门各看各的：资质一致性冲突、资格类审查项判不通过 → 资格没过；★未响应、响应类审查项判不通过 → 响应性没过
  const qualificationFailed =
    input.qualConflict || gateFailures.some((g) => g.category === 'QUALIFICATION');
  const responsiveFailed = hasUnmetStar || gateFailures.some((g) => g.category === 'RESPONSIVE');
  const fail = qualificationFailed || responsiveFailed;

  const qualificationStatus: QualificationDecision['qualificationStatus'] = fail ? '不通过' : '通过';
  // 只因为资质一致性冲突而不过时，风险等级维持原来的算法（不因此升高）
  const riskLevel: QualificationDecision['riskLevel'] =
    hasUnmetStar || gateFailures.length > 0 || input.concordanceConflictCount > 0
      ? 'high'
      : input.concordanceWarningCount > 0
        ? 'medium'
        : 'low';

  // 附注两段：★未响应、审查项判不通过；都有时用「；」连
  const parts: string[] = [];
  if (hasUnmetStar) parts.push(`存在未响应的 ★实质性条款：${unmet.join('、')}`);
  if (gateFailures.length > 0) {
    parts.push(`审查项判不通过：${gateFailures.map((g) => (g.reason ? `${g.name}（${g.reason}）` : g.name)).join('、')}`);
  }
  const autoNote = parts.length > 0 ? `[自动] ${parts.join('；')}` : null;
  return { qualificationStatus, riskLevel, autoNote };
}

/** 审查项里判不通过的：只看资格、响应两类里满分为 0 的，待核对（null）不算；有分值的评分项不看结论 */
export function collectGateFailures(
  scoreItems: ReadonlyArray<{
    category: string;
    name: string;
    pass?: boolean | null;
    reason?: string | null;
    maxScore?: number | string | null;
  }>,
): GateFailure[] {
  const failures: GateFailure[] = [];
  for (const item of scoreItems) {
    if (!isReviewItem(item) || item.pass !== false) continue;
    failures.push(item.reason ? { category: item.category, name: item.name, reason: item.reason } : { category: item.category, name: item.name });
  }
  return failures;
}
