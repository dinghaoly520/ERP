/**
 * 企业资料「主体业绩」变更口径（2026-12-10 用户裁定：变更时新增的业绩按注册新口径，变更前已在库的存量不强制）。
 * 此前编辑器是旧口径——只填项目名称加一份证明的新业绩可以直接提交（全链路核验实录）。
 * - 草稿行换成注册向导的表单行（三张页位 + 其他证明 + 汇款/发票），拆合走共用模块 performance-proof-files；
 * - 新增业绩：全字段必填 + 合同首页 / 目录页 / 盖章签字页 + 银行汇款凭证或发票，缺什么点名什么；
 * - 存量业绩：保持可用——改文字、补材料都行，不补也能提交（仍须有一份非汇款证明）；
 * - 提交后总数不得少于 2 项（注册口径）；库中原有不足 2 项的存量供应商不强制补，但不能再减少。
 * 页面带路由和接口，跑不了行为测试，照本目录其它用例的做法：读源码、按代码行断言；
 * 缺项判定的取值在 performance-proof-files.test 按行为测。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { stripComments } from "./helpers/strip-comments";

const flatOf = (src: string) => stripComments(src).replace(/\s+/g, " ");
const profile = flatOf(readFileSync(new URL("../../app/(main)/profile/page.tsx", import.meta.url), "utf8"));
const css = readFileSync(new URL("../../styles/pages/profile.css", import.meta.url), "utf8");

test("草稿行 = 注册向导的表单行 + 是否本次新增；加载与组装都走共用模块", () => {
  assert.ok(profile.includes("type PerfDraft = PerformanceRow & { isNew?: boolean };"), "草稿行类型");
  assert.ok(profile.includes("const emptyPerf = (): PerfDraft => ({ ...performanceRowFromStored({}), isNew: true });"), "新行从空表单行起、标记为新增");
  assert.ok(profile.includes(".map((x: any) => performanceRowFromStored(x))"), "存量业绩按 kind 拆回页位（旧数据进其他证明）");
  assert.ok(
    profile.includes("const normPerf = (p: PerfDraft) => ({ projectName: p.projectName.trim(), clientName: p.clientName.trim(), contractAmount: p.contractAmount.trim(), signDate: p.signDate, description: p.description.trim(), proofFiles: performanceProofFilesOf(p) });"),
    "提交载荷与改动比较基准都用共用组装",
  );
});

test("页位上传：三张页各自一个位，文件名带页别前缀（审核端平铺可辨）", () => {
  for (const [slot, label] of [["contractFirstPage", "合同首页"], ["contractTocPage", "目录页"], ["contractSignPage", "盖章签字页"]]) {
    assert.ok(profile.includes(`["${slot}", "${label}"]`), `页位 ${label}`);
    assert.ok(profile.includes("`${label}·${name}`"), `${label} 的文件名前缀`);
  }
  assert.ok(profile.includes("const crPerfUploadPage = async (i: number, e: React.ChangeEvent<HTMLInputElement>, slot: PerfPageSlot) =>"), "页位上传函数");
  assert.ok(profile.includes("const crPerfSetPage = (i: number, slot: PerfPageSlot, file: PerformanceProofFile | null) =>"), "页位赋值函数");
});

test("提交校验：新增业绩按注册口径点名缺项；存量业绩不强制补；总数不少于 2 项（存量不足 2 项的不强制补）", () => {
  assert.ok(
    profile.includes("const rows = crPerfs.filter((p) => !(p.isNew && isPerformanceRowEmpty(p))).map(normPerf);"),
    "整行全空的新增行不提交（误点「添加业绩」不阻塞）",
  );
  assert.ok(profile.includes('if (rows.some((p) => !p.projectName)) { toast.warning("业绩项目名称为必填项"); return; }'), "项目名称仍必填");
  assert.ok(
    profile.includes('if (p.isNew && !isPerformanceRowEmpty(p)) { const miss = missingForNewPerformance(p); if (miss.length > 0) { toast.warning(`新增业绩「${p.projectName.trim() || `第 ${i + 1} 项`}」还缺：${miss.join("、")}`); return; } }'),
    "新增业绩缺项逐项点名",
  );
  assert.ok(profile.includes("const floor = Math.min(2, performances.length);"), "总数下限：2 项，或存量原有项数（不足 2 项时不强制补）");
  assert.ok(profile.includes('if (rows.length < floor) { toast.warning(`提交后须至少保留 ${floor} 项业绩`); return; }'), "删到下限以下拦下");
  assert.ok(
    profile.includes('toast.warning("每项业绩须至少上传一份证明材料，银行汇款凭证不作为证明材料")'),
    "存量业绩的既有规则保留（至少一份非汇款证明）",
  );
  const newRuleAt = profile.indexOf("if (p.isNew && !isPerformanceRowEmpty(p)) { const miss = missingForNewPerformance(p);");
  const oldRuleAt = profile.indexOf('toast.warning("每项业绩须至少上传一份证明材料');
  assert.ok(newRuleAt > 0 && oldRuleAt > newRuleAt, "新增口径的检查在既有规则之前——先说清新增的缺什么");
});

test("编辑器：新增行有标记与必填星，存量行不标必填并说明不强制补传", () => {
  assert.ok(profile.includes('<span className={cn("crp-row-idx", p.isNew && "is-new")}>业绩 {i + 1}{p.isNew && " · 新增"}</span>'), "新增行标记");
  assert.ok(profile.includes('{p.isNew && <> <i>*</i></>}{!p.isNew && <span className="crp-opt">（选填）</span>}', ), "存量行的选填项仍标选填、新增行标必填");
  assert.ok(profile.includes("存量业绩不强制补传；补传后按页归类"), "存量行说明");
  assert.ok(profile.includes("合同首页、目录页、盖章签字页均须上传"), "新增行说明");
  assert.ok(profile.includes('placeholder="业主/客户名称"'), "占位符与注册同款");
  assert.ok(css.includes(".crp-perf-pages {"), "页位栅格样式");
});
