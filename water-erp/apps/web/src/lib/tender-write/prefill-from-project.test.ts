import test from "node:test";
import assert from "node:assert/strict";

import { getAiGenerationFields, buildPrefillFromProject, mergePrefillFillingGaps, mergeIfUntouched } from "./prefill-from-project";
import type { ProjectManagementItem } from "@/lib/types/project-management";
import type { TenderDocumentType } from "@/lib/types/tender-write";

/** 2026-10-30 实录契约：项目名称不入 AI 生成清单——名称权威来源是 PMI 标题（预填），
 *  LLM 拿全套素材只会写出整段项目综述盖掉名称（服务端同款纵深拦截 PROJECT_NAME_NO_AI）。 */
test("getAiGenerationFields：所有类型均不含 projectName（项目名称只预填不 AI 生成）", () => {
  const types: TenderDocumentType[] = [
    "COMPETITIVE_NEGOTIATION",
    "SINGLE_SOURCE",
    "INQUIRY_PURCHASE",
    "INTERNAL_BIDDING",
    "INVITED_BIDDING",
  ];
  for (const t of types) {
    const fields = getAiGenerationFields(t).map((f) => f.fieldKey);
    assert.ok(!fields.includes("projectName"), `${t} 不应把 projectName 列入 AI 生成`);
  }
});

test("getAiGenerationFields：清单内字段必须都能解析到 aiPrompt（防再混入无提示词字段）", () => {
  const types: TenderDocumentType[] = [
    "COMPETITIVE_NEGOTIATION",
    "SINGLE_SOURCE",
    "INQUIRY_PURCHASE",
    "INTERNAL_BIDDING",
    "INVITED_BIDDING",
  ];
  for (const t of types) {
    for (const f of getAiGenerationFields(t)) {
      assert.ok(f.aiPrompt && f.aiPrompt.length > 10, `${t}.${f.fieldKey} 缺 aiPrompt——无提示词字段会被服务端「生成专业内容」兜底prompt带偏`);
    }
  }
});

test("getAiGenerationFields：quotationLetter 提示词为表格版口径（批量双版本生成的表格版来源，2026-11-12 裁定）", () => {
  const types: TenderDocumentType[] = [
    "COMPETITIVE_NEGOTIATION",
    "SINGLE_SOURCE",
    "INQUIRY_PURCHASE",
    "INTERNAL_BIDDING",
    "INVITED_BIDDING",
  ];
  for (const t of types) {
    const f = getAiGenerationFields(t).find((x) => x.fieldKey === "quotationLetter");
    // 表格版提示词=Tab 分隔表格制式；文字版由批量通道用 QUOTATION_TEXT_VERSION_PROMPT 另行生成
    assert.ok(f?.aiPrompt?.includes("必须以制表符"), `${t} 应为表格制式提示词（表格版来源）`);
  }
});

const mkProject = (): ProjectManagementItem =>
  ({
    id: "pmi-1",
    title: "便携式全液压岩心钻机（800型）采购",
    requesterName: "张维刚",
    requesterDepartment: "工程勘察院/钻探室",
    procurementMethod: "邀请招标",
    budgetAmount: 873000,
    supplierRequirements: "见附件",
  }) as unknown as ProjectManagementItem;

test("buildPrefillFromProject：项目名称预填 PMI 标题（各类型一致）", () => {
  for (const t of ["COMPETITIVE_NEGOTIATION", "SINGLE_SOURCE", "INQUIRY_PURCHASE", "INTERNAL_BIDDING", "INVITED_BIDDING"] as TenderDocumentType[]) {
    const prefill = buildPrefillFromProject(mkProject(), t) as Record<string, unknown>;
    assert.equal(prefill.projectName, "便携式全液压岩心钻机（800型）采购");
  }
});

test("mergePrefillFillingGaps：非空草稿字段不被预填顶掉（projectName 综述/供应商名同款保护）", () => {
  const merged = mergePrefillFillingGaps(
    { projectName: "用户已改的名称", maxPrice: "" },
    { projectName: "预填标题", maxPrice: "100" },
  );
  assert.equal(merged.projectName, "用户已改的名称");
  assert.equal((merged as Record<string, unknown>).maxPrice, "100");
});

// ── mergeIfUntouched：慢请求转后台后结果晚到，只写这期间没动过的字段（2026-11-25）──

test("mergeIfUntouched：请求发出后没动过的字段采用新值，动过的（含清空）保留当前值", () => {
  const atRequest = { contactName: "张三", contactPhone: "", remark: "旧备注", projectName: "原名称" };
  const current = { contactName: "李四（用户改的）", contactPhone: "", remark: "", projectName: "原名称" };
  const merged = mergeIfUntouched(current, atRequest, {
    contactName: "王五", contactPhone: "028-123", remark: "解析备注", projectName: "新名称",
  });
  assert.equal(merged.contactName, "李四（用户改的）"); // 等待期间用户改过：不盖
  assert.equal(merged.contactPhone, "028-123"); // 一直空着：补上
  assert.equal(merged.remark, ""); // 等待期间用户清空了：尊重用户
  assert.equal(merged.projectName, "新名称");
});

test("mergeIfUntouched：没人动过时与直接展开新值的结果一致（加守卫不改变原行为）", () => {
  const current = { a: "1", b: "", c: "3" };
  const incoming = { a: "x", b: "y", d: "z" };
  assert.deepEqual(mergeIfUntouched(current, current, incoming), { ...current, ...incoming });
});

test("mergeIfUntouched：没有可写的字段时原样返回同一个对象，不改入参", () => {
  const current = { a: "改过了", b: "保留" };
  const incoming = { a: "新值" };
  assert.equal(mergeIfUntouched(current, { a: "原值", b: "保留" }, incoming), current);
  assert.deepEqual(current, { a: "改过了", b: "保留" });
  assert.deepEqual(incoming, { a: "新值" });
});

test("mergeIfUntouched：空串与缺值算同一个值（表单里没填过与清空后没区别）", () => {
  const merged = mergeIfUntouched({ note: "" }, { note: undefined }, { note: "解析值" });
  assert.equal(merged.note, "解析值");
});
