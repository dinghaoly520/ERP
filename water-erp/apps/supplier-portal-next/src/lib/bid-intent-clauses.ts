import type { ClauseAckInput, QualificationClauseCheckResult, QualificationClauseItem } from "./api/bid";

/** 拟参与两阶段确认里不依赖页面的判定（2026-12-11 资格条款流）——确认弹窗与用例共用。
 *  AI 检验只是提示：标红不拦勾选，降级不免勾选；勾选是否齐全与后端同一把尺（逐条全覆盖）。 */

/** 读条款集的接口没有这一项时的状态码（门户先于接口上线、或接口回退）——读的时候声明这两类不弹提示 */
export const CLAUSES_ENDPOINT_MISSING_STATUSES: number[] = [404, 405];

/** 阶段一「确认参与」的第一步：读公告的资格条件条款。
 *  回空数组 = 按公告没带条款走原来的路（本来就没带，或读条款集这一项接口还没有——那版接口的确认同样不认条款，
 *  放行就是现状）；回非空 = 进阶段二逐条勾选。
 *  其余读不到的情形原样抛出，由调用方留在这一步（接口层已提示） */
export async function loadIntentClauses(
  read: () => Promise<{ clauses?: QualificationClauseItem[] } | null | undefined>,
): Promise<QualificationClauseItem[]> {
  let set: { clauses?: QualificationClauseItem[] } | null | undefined;
  try {
    set = await read();
  } catch (error) {
    if (clausesEndpointMissing(error)) return [];
    throw error;
  }
  return set?.clauses ?? [];
}

/** 读条款集失败是不是因为「接口还没有这一项」。只看状态码：路由层的 404 没有业务码，
 *  项目不存在的 404 同样放行——放行后去调确认接口，由它把「项目不存在」说出来 */
function clausesEndpointMissing(error: unknown): boolean {
  const status = typeof error === "object" && error !== null ? (error as { status?: unknown }).status : undefined;
  return typeof status === "number" && CLAUSES_ENDPOINT_MISSING_STATUSES.includes(status);
}

/** 每一条都勾了才 true；清单为空回 false（没有条款的公告不走这一步，防御） */
export function allClausesChecked(clauses: ReadonlyArray<{ id: string }>, checkedIds: ReadonlySet<string>): boolean {
  return clauses.length > 0 && clauses.every((c) => checkedIds.has(c.id));
}

/** 条款行的标色类：只有「不符合」标红（裁定 7）——待核实、符合、没有结论都不标 */
export function clauseFlagClass(status: string | undefined): string {
  return status === "不符合" ? "is-failed" : "";
}

export type ClauseCheckResults = ReadonlyMap<string, { clauseId: string; status: string; note?: string }>;

/** 检验结论按条款编号取用。没检验、检验降级都回 null——没有可显示的结论，一条也不标 */
export function clauseCheckById(check: QualificationClauseCheckResult | null | undefined): ClauseCheckResults | null {
  if (!check || check.degraded) return null;
  return new Map((check.results ?? []).map((r) => [r.clauseId, r] as const));
}

/** 全部勾选时交给确认接口的勾选记录：逐条都带；有检验结论的带上结论，没检验或检验降级的不带（裁定 4） */
export function buildClauseAcks(
  clauses: ReadonlyArray<{ id: string }>,
  check: QualificationClauseCheckResult | null | undefined,
): ClauseAckInput[] {
  const byId = clauseCheckById(check);
  return clauses.map((c) => {
    const status = byId?.get(c.id)?.status;
    return { clauseId: c.id, checked: true, ...(status ? { aiStatus: status } : {}) };
  });
}
