/**
 * 主体业绩大改（2026-12-09 用户裁定）：
 * - 至少填写 2 项业绩（原整块选填），各项信息均必填（业主/客户、合同金额、签订日期、业绩描述由选填改必填）；
 * - 证明材料须含三张必传页：合同首页、目录页、盖章签字页（各自独立上传口）；
 * - 银行汇款凭证 / 发票至少上传 1 份；
 * - 入库仍并进 proofFiles（kind 标记三张页、名称带页别前缀），补正/撤回回填按 kind 拆回。
 * 注册页带路由与接口，跑不了行为测试，照本目录其它用例的做法：读源码、按代码行断言。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { stripComments } from "./helpers/strip-comments";

const src = readFileSync(new URL("../../components/registration/registration-wizard.tsx", import.meta.url), "utf8");
/** 去注释（共用的那一份）、连续空白并成一个空格——断言不受缩进影响 */
const flat = stripComments(src).replace(/\s+/g, " ");

test("业绩数量与字段：至少 2 项、各项信息均必填", () => {
  assert.ok(
    flat.includes('if (perfs.filter((p) => !isPerfRowEmpty(p)).length < 2) e.perfs = "请至少填写 2 项业绩";'),
    "整块数量闸：至少 2 项业绩",
  );
  assert.ok(flat.includes('e[`perf-x-${i}-client`] = "请输入业主/客户"'), "业主/客户必填");
  assert.ok(flat.includes('e[`perf-x-${i}-amount`] = "请输入合同金额"'), "合同金额必填");
  assert.ok(flat.includes('e[`perf-x-${i}-date`] = "请选择签订日期"'), "签订日期必填");
  assert.ok(flat.includes('e[`perf-x-${i}-desc`] = "请输入业绩描述"'), "业绩描述必填");
  assert.ok(flat.includes('"业主/客户名称"'), "业主/客户占位符改为实指（原占位符就叫「选填」）");
  assert.ok(!flat.includes("选填：供货范围"), "业绩描述占位符去掉「选填」");
  assert.ok(flat.includes('), "业主/客户名称"), true)}'), "业主/客户带必填标记");
  assert.ok(flat.includes('), "如：940 万元"), true)}'), "合同金额带必填标记");
  assert.ok(flat.includes("{ ...x, signDate: e.target.value } : x)))} />, true)}"), "签订日期带必填标记");
  assert.ok(flat.includes('placeholder="供货范围/工程内容等"'), "业绩描述占位符");
  assert.ok(flat.includes("须至少填写 2 项业绩"), "区块提示写明至少 2 项");
  assert.ok(!flat.includes("整个板块选填"), "不再有「整个板块选填」的提示");
});

test("三张必传页与汇款/发票：独立上传口 + 各自错误文案", () => {
  assert.ok(flat.includes("证明材料（合同首页、目录页、盖章签字页均须上传）"), "证明材料标签写明三张页");
  assert.ok(flat.includes('e[`perf-${i}-contractFirst`] = "请上传合同首页"'), "合同首页必传");
  assert.ok(flat.includes('e[`perf-${i}-contractToc`] = "请上传合同目录页"'), "目录页必传");
  assert.ok(flat.includes('e[`perf-${i}-contractSign`] = "请上传合同盖章签字页"'), "盖章签字页必传");
  assert.ok(flat.includes("银行汇款凭证 / 发票（至少上传 1 份）"), "汇款/发票标签写明至少 1 份");
  assert.ok(flat.includes('e[`perf-${i}-paymentProofs`] = "请至少上传 1 份银行汇款凭证或发票"'), "汇款/发票至少 1 份");
  assert.ok(flat.includes("{errors.perfs && <span className=\"reg-error-text\" role=\"alert\">{errors.perfs}</span>}"), "整块数量错误有展示位");
});

test("入库与回填：kind 标记三张页、页别前缀进名称，注册与补正两条提交路共用", () => {
  assert.ok(flat.includes('performanceProofFilesOf as perfProofFilesOf'), "入库载荷函数从共用模块引入（performance-proof-files，与业绩变更编辑器同一份）");
  // kind 标记的组装在共用模块里（拆合与往返按行为测：performance-proof-files.test）
  const lib = readFileSync(new URL("../performance-proof-files.ts", import.meta.url), "utf8");
  for (const kind of ["contract_first", "contract_toc", "contract_sign"]) {
    assert.ok(lib.includes(`kind: "${kind}"`), `共用模块带 ${kind} 标记`);
  }
  assert.ok(flat.includes("`合同首页·${a.originalName}`"), "页别前缀进文件名（审核端平铺展示可辨认）");
  assert.equal(flat.split("proofFiles: perfProofFilesOf(p)").length - 1, 3, "注册、补正、转正三条提交路都走单源函数");
  assert.equal(flat.split("performances: perfs.filter((p) => !isPerfRowEmpty(p)).map((p) => ({").length - 1, 3, "三条提交路的非空行过滤同口径");
  assert.ok(flat.includes('performanceRowFromStored as perfRowFromStored'), "回填拆行函数从共用模块引入");
  assert.ok(!flat.includes("function perfProofFilesOf("), "向导里不再自写组装函数");
  assert.ok(flat.includes("setPerfs((d.performances ?? []).map((p: any) => perfRowFromStored(p)));"), "补正/撤回回填走拆行函数");
  assert.ok(flat.includes("contractFirstPage: p.contractFirstPage ?? null"), "草稿恢复对旧草稿兜底（无三页字段时置空）");
  assert.ok(flat.includes("p.extraProofs ?? legacy.proofFiles ?? []"), "旧草稿的平铺证明材料归入其他证明");
});

test("确认提交页：业绩行与板块标题不再写「选填」，补显汇款/发票份数", () => {
  assert.ok(flat.includes("汇款/发票 {p.paymentProofs.length} 份"), "业绩行补显汇款/发票份数");
  assert.ok(flat.includes("主体业绩（{perfs.filter((p) => p.projectName.trim()).length}）"), "板块标题去掉「选填」");
  assert.ok(!flat.includes("未填写（业绩为选填）"), "空态不再说业绩为选填");
});
