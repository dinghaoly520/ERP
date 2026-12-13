/**
 * 主体业绩的表单行 ⇄ 入库载荷（2026-12-10 全链路核验后抽出共用）：
 * 注册向导（注册 / 补正 / 转正三条提交路）与企业资料「主体业绩」变更编辑器共用同一份拆合逻辑——
 * 三张必传页（合同首页 / 目录页 / 盖章签字页）各自一个页位、其他证明材料与汇款/发票各一个列表，
 * 入库并进 proofFiles、用 kind 标记用途。纯函数，按行为测。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  isPerformanceRowEmpty,
  missingForNewPerformance,
  performanceProofFilesOf,
  performanceRowFromStored,
  type PerformanceRow,
} from "../performance-proof-files";

const file = (kind: string, n = 1) => ({ name: `${kind}${n}.pdf`, url: `/f/${kind}${n}`, kind });

const fullRow = (): PerformanceRow => ({
  projectName: "甲项目", clientName: "业主", contractAmount: "100 万元", signDate: "2025-01-01", description: "供货",
  contractFirstPage: { name: "合同首页·a.pdf", url: "/f/first" }, contractTocPage: { name: "目录页·b.pdf", url: "/f/toc" },
  contractSignPage: { name: "盖章签字页·c.pdf", url: "/f/sign" },
  extraProofs: [{ name: "验收单.pdf", url: "/f/extra" }], paymentProofs: [{ name: "发票.pdf", url: "/f/pay" }],
});

test("表单行 → 入库：三张页带 kind 且顺序固定（合同首页、目录页、盖章签字页、其他证明、汇款/发票）", () => {
  assert.deepEqual(performanceProofFilesOf(fullRow()), [
    { name: "合同首页·a.pdf", url: "/f/first", kind: "contract_first" },
    { name: "目录页·b.pdf", url: "/f/toc", kind: "contract_toc" },
    { name: "盖章签字页·c.pdf", url: "/f/sign", kind: "contract_sign" },
    { name: "验收单.pdf", url: "/f/extra", kind: "proof" },
    { name: "发票.pdf", url: "/f/pay", kind: "payment" },
  ]);
});

test("入库 → 表单行：注册口径的数据原样拆回，往返不变", () => {
  const files = performanceProofFilesOf(fullRow());
  const row = performanceRowFromStored({ projectName: "甲项目", clientName: "业主", contractAmount: "100 万元", signDate: "2025-01-01T00:00:00.000Z", description: "供货", proofFiles: files });
  assert.deepEqual(row, { ...fullRow(), signDate: "2025-01-01" }, "日期取日期段");
  assert.deepEqual(performanceProofFilesOf(row), files, "再组装一次与入库相同");
});

test("旧数据（无 kind）全部进其他证明；汇款凭证（payment）进汇款/发票", () => {
  const row = performanceRowFromStored({ projectName: "旧项目", proofFiles: [{ name: "老合同.pdf", url: "/f/old" }, { name: "汇款.png", url: "/f/pay", kind: "payment" }] });
  assert.equal(row.contractFirstPage, null);
  assert.deepEqual(row.extraProofs, [{ name: "老合同.pdf", url: "/f/old" }]);
  assert.deepEqual(row.paymentProofs, [{ name: "汇款.png", url: "/f/pay" }]);
  assert.equal(row.clientName, "", "缺的文本项补空串");
});

test("同一种页有多份（旧变更编辑器可传多份）：第一份进页位、其余进其他证明，不丢文件", () => {
  const row = performanceRowFromStored({ projectName: "x", proofFiles: [file("contract_first", 1), file("contract_first", 2), file("payment", 1), file("payment", 2)] });
  assert.deepEqual(row.contractFirstPage, { name: "contract_first1.pdf", url: "/f/contract_first1" });
  assert.deepEqual(row.extraProofs, [{ name: "contract_first2.pdf", url: "/f/contract_first2" }]);
  assert.equal(row.paymentProofs.length, 2);
  assert.equal(performanceProofFilesOf(row).length, 4, "组装后文件数不变");
});

test("整行全空判定：任何一项有内容就不算空", () => {
  const empty = performanceRowFromStored({});
  assert.equal(isPerformanceRowEmpty(empty), true);
  assert.equal(isPerformanceRowEmpty({ ...empty, signDate: "2025-01-01" }), false);
  assert.equal(isPerformanceRowEmpty({ ...empty, paymentProofs: [{ name: "x", url: "/f/x" }] }), false);
});

test("新增业绩的注册口径检查：缺什么点名什么（字段 + 三张页 + 汇款/发票）", () => {
  assert.deepEqual(missingForNewPerformance(fullRow()), []);
  const empty = performanceRowFromStored({ projectName: "只有名称" });
  assert.deepEqual(missingForNewPerformance(empty), ["业主/客户", "合同金额", "签订日期", "业绩描述", "合同首页", "目录页", "盖章签字页", "银行汇款凭证或发票"]);
  assert.deepEqual(missingForNewPerformance(performanceRowFromStored({ projectName: "x", clientName: "c", contractAmount: "1", signDate: "2025-01-01", description: "d", proofFiles: [file("contract_first"), file("payment")] })), ["目录页", "盖章签字页"]);
});

test("两处消费面都从共用模块引入，不再各写一份", () => {
  const wizard = readFileSync(new URL("../../components/registration/registration-wizard.tsx", import.meta.url), "utf8");
  const profile = readFileSync(new URL("../../app/(main)/profile/page.tsx", import.meta.url), "utf8");
  assert.ok(wizard.includes('from "@/lib/performance-proof-files"'), "注册向导引入共用模块");
  assert.ok(!wizard.includes("function perfProofFilesOf("), "向导里不再自写组装函数");
  assert.ok(profile.includes('from "@/lib/performance-proof-files"'), "企业资料页引入共用模块（业绩变更编辑器）");
});
