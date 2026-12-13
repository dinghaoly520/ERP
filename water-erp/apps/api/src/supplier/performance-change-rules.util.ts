import { BadRequestException } from '@nestjs/common';

/**
 * 业绩变更的接口口径（2026-12-10 用户裁定「变更时新增的业绩按注册新口径，变更前已在库的存量不强制」）。
 *
 * :3004 的变更编辑器早已按这套规则把关，此前接口侧没有同款校验——直接调接口仍能提交简略的新增业绩，
 * 审批也只做最小校验。提交（门户与直连两条路由）和审批共用这一把尺，口径只有这一份
 * （与供应商门户前端 lib/performance-proof-files 的 missingForNewPerformance 同规则）：
 * - 每一行：项目名称必填，至少一份非汇款证明；
 * - 新增行：全字段必填 + 合同首页 / 目录页 / 盖章签字页 + 银行汇款凭证或发票，缺什么点名什么；
 * - 提交后总数不少于 2 项；库里原有不足 2 项的不强制补，但不能再减少。
 *
 * 「存量」= 变更提交那一刻已在库的业绩。提交时点查库；审批时点读变更记录的原值快照（提交时由
 * captureChangeOldValue 落的）——没有快照的老记录（2026-12-02 之前提交）判不出哪些是新增，只做最小校验。
 */

export interface PerformanceChangeRow {
  projectName?: unknown;
  clientName?: unknown;
  contractAmount?: unknown;
  signDate?: unknown;
  description?: unknown;
  proofFiles?: unknown;
}

/** 提交时点的库内业绩（项目名称集合 + 项数）；null = 没有原值快照的老记录 */
export interface ExistingPerformances {
  names: ReadonlySet<string>;
  count: number;
}

const invalid = (error: string) => new BadRequestException({ error, code: 'INVALID_PERFORMANCES' });

/** 解析变更载荷（整体替换的 newValue：JSON 数组）；不是数组或坏 JSON → INVALID_PERFORMANCES */
export function parsePerformanceChangeRows(newValue: string | null | undefined): PerformanceChangeRow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(newValue || '[]');
  } catch {
    throw invalid('业绩格式不正确');
  }
  if (!Array.isArray(parsed)) throw invalid('业绩格式不正确');
  return parsed.filter((row) => !!row && typeof row === 'object') as PerformanceChangeRow[];
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const proofKinds = (row: PerformanceChangeRow): Set<string> => {
  const files = Array.isArray(row.proofFiles) ? row.proofFiles : [];
  const kinds = new Set<string>();
  for (const f of files) {
    if (f && typeof f === 'object' && typeof (f as { url?: unknown }).url === 'string') {
      const kind = (f as { kind?: unknown }).kind;
      kinds.add(typeof kind === 'string' && kind ? kind : 'proof');
    }
  }
  return kinds;
};

/**
 * 业绩变更载荷校验。existing = 提交时点的库内业绩（提交时点查库、审批时点取原值快照）；
 * null = 没有快照的老记录，判不出新增，只做最小校验。
 */
export function assertPerformanceChangeAcceptable(rows: PerformanceChangeRow[], existing: ExistingPerformances | null): void {
  for (const row of rows) {
    const name = text(row.projectName);
    if (!name) throw invalid('业绩项目名称必填');
    const kinds = proofKinds(row);
    if (kinds.size === 0) throw invalid('业绩须包含证明材料');
    if (!([...kinds].some((kind) => kind !== 'payment'))) throw invalid('业绩须包含证明材料，银行汇款凭证不作为证明材料');
    if (!existing || existing.names.has(name)) continue; // 存量行（或判不出的老记录）：不强制补
    const missing: string[] = [];
    if (!text(row.clientName)) missing.push('业主/客户');
    if (!text(row.contractAmount)) missing.push('合同金额');
    if (!text(row.signDate)) missing.push('签订日期');
    if (!text(row.description)) missing.push('业绩描述');
    if (!kinds.has('contract_first')) missing.push('合同首页');
    if (!kinds.has('contract_toc')) missing.push('目录页');
    if (!kinds.has('contract_sign')) missing.push('盖章签字页');
    if (!kinds.has('payment')) missing.push('银行汇款凭证或发票');
    if (missing.length > 0) throw invalid(`新增业绩「${name}」还缺：${missing.join('、')}`);
  }
  // 总数下限（注册口径 2 项）：库里原有不足 2 项的不强制补，但不能再减少
  if (existing) {
    const floor = Math.min(2, existing.count);
    if (rows.length < floor) throw invalid(`提交后须至少保留 ${floor} 项业绩`);
  }
}

/** 从变更记录的原值快照（captureChangeOldValue 的 performances 形态）还原「提交时点的库内业绩」；没有快照返回 null */
export function existingFromSnapshot(oldValue: string | null | undefined): ExistingPerformances | null {
  if (!oldValue) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(oldValue);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const names = parsed
    .map((row) => text((row as PerformanceChangeRow | null)?.projectName))
    .filter(Boolean);
  return { names: new Set(names), count: parsed.length };
}

type PerformanceReader = { supplierPerformance: { findMany: (args: unknown) => Promise<Array<{ projectName: string }>> } };

/** 提交时点查库：供应商当前的自报业绩行（奖惩行不算业绩） */
export async function loadExistingPerformances(prisma: PerformanceReader, supplierId: string): Promise<ExistingPerformances> {
  const rows = await prisma.supplierPerformance.findMany({
    where: { supplierId, recordType: 'performance' },
    select: { projectName: true },
  });
  return { names: new Set(rows.map((r) => r.projectName)), count: rows.length };
}
