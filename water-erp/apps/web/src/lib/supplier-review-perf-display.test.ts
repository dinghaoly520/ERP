import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 注册业绩大改（2026-12-09）在 :3005 审核面的联动收口：
 * - 注册审核中心（review-center-modal）：业绩空态不再说「注册时选填」（业绩已改为至少 2 项必填）；
 *   证明文件名缺失时按 kind 兜底命名——三张必传页（合同首页/目录页/盖章签字页）与
 *   汇款凭证/发票各叫各的名，旧数据无 kind 一律「证明材料」；
 * - 供应商库详情：汇款文件组的提示不再只写「银行汇款凭证」（该组现在也收发票）。
 * 弹窗带路由和接口，跑不了行为测试，照惯例读源码、按代码行断言。
 */

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const flatOf = (src: string) => stripComments(src).replace(/\s+/g, " ");

const modal = flatOf(read("../components/supplier/registration-material-sections.tsx")); // 2026-12-10 分节抽成共用组件
const detail = flatOf(read("../app/(main)/supplier/[id]/page.tsx"));

test("注册审核中心：业绩空态不再说选填，证明文件按 kind 兜底命名", () => {
  assert.ok(!modal.includes("未登记主体业绩（注册时选填）"), "空态不再说「注册时选填」");
  assert.ok(modal.includes("未登记主体业绩"), "空态文案保留「未登记主体业绩」");
  assert.ok(modal.includes("function perfFileLabel"), "有 kind→标签兜底函数");
  assert.ok(modal.includes("if (f.kind === 'payment') return '汇款凭证 / 发票';"), "payment 兜底叫「汇款凭证 / 发票」");
  assert.ok(modal.includes("if (f.kind === 'contract_first') return '合同首页';"), "contract_first 兜底叫「合同首页」");
  assert.ok(modal.includes("if (f.kind === 'contract_toc') return '目录页';"), "contract_toc 兜底叫「目录页」");
  assert.ok(modal.includes("if (f.kind === 'contract_sign') return '盖章签字页';"), "contract_sign 兜底叫「盖章签字页」");
  assert.ok(modal.includes("name={perfFileLabel(f)} caption={perfFileLabel(f)}"), "MediaThumb 的 name/caption 走兜底函数");
});

test("供应商库详情：汇款文件组的提示改为「银行汇款凭证 / 发票」", () => {
  assert.ok(detail.includes('title="银行汇款凭证 / 发票"'), "组提示写明含发票");
  assert.ok(!detail.includes('title="银行汇款凭证"'), "旧的只写汇款凭证的组提示不再有");
  assert.ok(detail.includes("`汇款凭证 / 发票 ${i + 1}`"), "文件名缺失时的兜底同步");
});
