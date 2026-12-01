/** 盖章版一致性记录（2026-12-01 一体化 spec §6 简化口径）：弹窗导出成功时记录
 *  {导出时间, 导出时校验戳}；评分标准任何编辑都会清空 scoreStandardPublishedAt
 *  （现有「修改即作废」机制）——记录的校验戳与当前值不一致即「导出后有变更」。 */
const KEY = (bpId: string) => `scoring-export-record:${bpId}`;
/** 写入后在 window 上广播（localStorage 本身不可订阅）——同页的评分标准编辑器据此即时重算提示 */
const CHANGE_EVENT = 'scoring-export-record:change';

export type ScoringExportRecord = { ts: number; validatedAt: string | null };

export function recordScoringExport(bpId: string, validatedAt: string | null): void {
  try {
    localStorage.setItem(KEY(bpId), JSON.stringify({ ts: Date.now(), validatedAt }));
    window.dispatchEvent(new Event(CHANGE_EVENT));
  } catch {}
}

/** 原始快照读——供 useSyncExternalStore 按值比较（字符串未变更即稳定，不会误触发重渲染） */
export function readScoringExportRecordRaw(bpId: string): string | null {
  try {
    return localStorage.getItem(KEY(bpId));
  } catch {
    return null;
  }
}

export function parseScoringExportRecord(raw: string | null): ScoringExportRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ScoringExportRecord>;
    return typeof parsed?.validatedAt === 'string' || parsed?.validatedAt === null
      ? { ts: Number(parsed.ts) || 0, validatedAt: parsed.validatedAt }
      : null;
  } catch {
    return null;
  }
}

export function readScoringExportRecord(bpId: string): ScoringExportRecord | null {
  return parseScoringExportRecord(readScoringExportRecordRaw(bpId));
}

/** 订阅记录变更：同页写入广播 + 跨标签页 storage 事件 */
export function subscribeScoringExportRecord(onChange: () => void): () => void {
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener('storage', onChange);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener('storage', onChange);
  };
}
