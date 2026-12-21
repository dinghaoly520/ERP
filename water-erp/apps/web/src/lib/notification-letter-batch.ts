/** 通知书批量连发清单（2026-12-21，spec 2026-12-21-notification-letter-winner-select-design）：
 *  winner 集合 × 送达/签收记录 的合并与默认勾选规则——已签收置灰不可选（后端
 *  AWARD_LETTER_ALREADY_SIGNED 硬闸）、已发未签收默认不勾（手勾=重发换文件）、未发默认全勾。
 *  AwardLetterStatus 无 supplierId，按 supplierName trim 全等匹配。 */
export type BatchRowStatus = 'undelivered' | 'delivered' | 'signed';

export interface WinnerOptionRow {
  supplierId: string;
  supplierName: string;
  bidPrice?: string | null;
}

export interface DeliveryLike {
  supplierName: string;
  deliveredAt?: string | null;
  signedAt?: string | null;
}

export function mergeDeliveryState(
  winners: WinnerOptionRow[],
  deliveries: DeliveryLike[],
): Array<WinnerOptionRow & { status: BatchRowStatus; checked: boolean; disabled: boolean }> {
  const byName = new Map<string, DeliveryLike>();
  for (const d of deliveries) {
    const key = (d.supplierName ?? '').trim();
    if (key) byName.set(key, d);
  }
  return winners.map((w) => {
    const d = byName.get(w.supplierName.trim());
    const status: BatchRowStatus = !d ? 'undelivered' : d.signedAt ? 'signed' : 'delivered';
    return {
      ...w,
      status,
      checked: status === 'undelivered',
      disabled: status === 'signed',
    };
  });
}
