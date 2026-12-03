/**
 * 公告预算 → 数值（2026-12-03 预算文字形态修复）：
 * 公告 metadata.budget 自本日起允许文字直显（「详见采购文件」等非数字文本原样入库、门户芯片原文展示），
 * 而 BidProject.budget / PMI.budget 等 Float 列放不下文字——消费端取数一律经本函数：
 * 纯数字（含数字串）取数，文字/空值取数不成落 null，绝不产出 NaN（Prisma Float 写 NaN 即抛错）。
 */
export function budgetNumberOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).trim();
  if (!s) return null; // 空串/纯空白——Number('')=0 会凭空造 0 元预算
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}
