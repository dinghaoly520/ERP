/** 中标公告发布软提醒（2026-12-18，spec 2026-12-18-winning-notice-import-winners）：
 *  公告勾选中标行 vs 定标事实 winner 集合 的差异比对。trim、去空、去重后按集合全等比对
 *  （不做模糊/包含）——联合体全称等如实填写情形对不上时由软提醒放行，不在此做归一。 */
export function diffWinnerMarks(
  checkedNames: string[],
  definitiveNames: string[],
): { ok: boolean; onlyInNotice: string[]; onlyInDefinitive: string[] } {
  const norm = (list: string[]) => [
    ...new Set(list.map((n) => (n ?? "").trim()).filter(Boolean)),
  ];
  const checked = norm(checkedNames);
  const definitive = norm(definitiveNames);
  const onlyInNotice = checked.filter((n) => !definitive.includes(n));
  const onlyInDefinitive = definitive.filter((n) => !checked.includes(n));
  return {
    ok: onlyInNotice.length === 0 && onlyInDefinitive.length === 0,
    onlyInNotice,
    onlyInDefinitive,
  };
}
