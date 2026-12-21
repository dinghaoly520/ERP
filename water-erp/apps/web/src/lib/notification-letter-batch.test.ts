import test from "node:test";
import assert from "node:assert/strict";
import { mergeDeliveryState, type WinnerOptionRow } from "./notification-letter-batch";

/** 通知书批量连发清单（spec 2026-12-21-notification-letter-winner-select-design §3）：
 *  送达/签收状态与默认勾选规则的单一实现。 */
const W = (id: string, name: string): WinnerOptionRow => ({ supplierId: id, supplierName: name });

test("无送达记录 → 全部未发、默认全勾", () => {
  const rows = mergeDeliveryState([W("a", "甲公司"), W("b", "乙公司")], []);
  assert.deepEqual(rows.map(r => [r.status, r.checked, r.disabled]),
    [["undelivered", true, false], ["undelivered", true, false]]);
});

test("已签收 → 置灰不可选；已发未签收 → 默认不勾可手勾", () => {
  const rows = mergeDeliveryState(
    [W("a", "甲公司"), W("b", "乙公司"), W("c", "丙公司")],
    [
      { supplierName: "甲公司", deliveredAt: "2026-12-01T00:00:00Z", signedAt: "2026-12-02T00:00:00Z" },
      { supplierName: "乙公司", deliveredAt: "2026-12-01T00:00:00Z", signedAt: null },
    ],
  );
  assert.deepEqual(rows.map(r => [r.status, r.checked, r.disabled]), [
    ["signed", false, true],
    ["delivered", false, false],
    ["undelivered", true, false],
  ]);
});

test("按名称 trim 匹配；对不上的送达记录忽略", () => {
  const rows = mergeDeliveryState([W("a", " 甲公司 ")],
    [{ supplierName: "甲公司", deliveredAt: "x", signedAt: null }, { supplierName: "别家", deliveredAt: "x", signedAt: null }]);
  assert.equal(rows[0].status, "delivered");
});

test("空 winner 集合 → 空清单", () => {
  assert.deepEqual(mergeDeliveryState([], [{ supplierName: "甲", deliveredAt: "x", signedAt: null }]), []);
});
