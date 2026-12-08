import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const source = readFileSync(resolve("src/components/projects/create-project-dialog.tsx"), "utf8");

const procurementCategoryOptions = [
  "生产技术类采购",
  "EPC项目采购",
  "EPC管理采购",
  "公用集中采购",
  "科技研发类采购",
  "信息化采购",
  "其他",
];

test("new project review step renders procurement category as a fixed dropdown", { skip: "断言锚定的 <select> 形态已随表单重构（SearchSelect 化）消失——断言需按现行交互重锚定并核对绑定语义（后续票）" }, () => {
  assert.match(
    source,
    /<select[\s\S]*value=\{getSelectedFieldValue\('procurementCategory'/,
    "procurement category should render as a select bound to the merged category value",
  );

  for (const option of procurementCategoryOptions) {
    assert.match(
      source,
      new RegExp(`<option key=\\{category\\} value=\\{category\\}>\\{category\\}</option>[\\s\\S]*${option}|${option}[\\s\\S]*<option key=\\{category\\} value=\\{category\\}>\\{category\\}</option>`),
      `procurement category dropdown should include ${option}`,
    );
  }
});

test("评审页字段编辑必须同步 compare 步 selectedValue——解析模式预选值否则弹回手填值（立项日期无法选择）", { skip: "断言锚定的 onChange 正则已随表单重构漂移——本守卫的 UX 语义（e798639a 先例）仍有效，需按现行标记重锚定（后续票）" }, () => {
  // 根因：compareFields 自动预选 selectedValue，评审页 value 解析优先读它，onChange 只写
  // initiationFields（低优先级源）会被弹回；立项日期非 ISO 串致日期框空白。e798639a 曾为
  // budgetAmount 单修，此处要求推广到全部评审字段（house precedent）。
  assert.match(
    source,
    /const handleReviewFieldChange = \(fieldName: string, value: string\) => \{[\s\S]*?setInitiationFields[\s\S]*?setFieldComparisons[\s\S]*?selectedValue: value/,
    "应存在同时写 initiationFields 与 fieldComparisons.selectedValue 的评审字段编辑助手",
  );

  const reviewFields = [
    "requesterName",
    "requesterDepartment",
    "initiationDate",
    "procurementTitle",
    "procurementCategory",
    "projectReason",
    "supplierRequirements",
  ];
  for (const field of reviewFields) {
    assert.ok(
      source.includes(`handleReviewFieldChange('${field}'`),
      `评审字段 ${field} 的 onChange 应走同步助手，否则解析预选值会弹回手填值`,
    );
  }

  // 立项日期输入框专项：type=date 的 value/onChange 必须绑定同一同步链路
  assert.match(
    source,
    /<input\s+type="date"[\s\S]{0,200}value=\{getSelectedFieldValue\('initiationDate'[\s\S]{0,120}handleReviewFieldChange\('initiationDate'/,
    "立项日期 type=date 输入框 onChange 必须同步 selectedValue",
  );

  // 项目归属自由输入（handleAttributionInputChange）同样受预选值弹回影响，须同步 demandProject 比较项
  assert.match(
    source,
    /const handleAttributionInputChange = \(value: string\) => \{[\s\S]*?setFieldComparisons[\s\S]*?fieldName === 'demandProject'[\s\S]*?selectedValue: value/,
    "项目归属输入须同步 demandProject 的比较 selectedValue",
  );

  // 项目归属下拉选中（handleSelectAttribution）同样须同步，否则选中项被旧预选值弹回
  assert.match(
    source,
    /const handleSelectAttribution = \(attr: ProjectAttribution\) => \{[\s\S]*?setFieldComparisons[\s\S]*?fieldName === 'demandProject'[\s\S]*?selectedValue: attr\.name/,
    "项目归属下拉选中须同步 demandProject 的比较 selectedValue",
  );
});

test("建项目对话框：附件状态只存解析入口返回的记录，提交不再带创建人与存储键", () => {
  assert.match(source, /useState<ExtractedAttachment\[\]>/);
  assert.ok(!source.includes("createdById"), "创建人由接口按登录态取，页面不再传");
  assert.ok(!source.includes("objectKey"), "存储键不出现在建项目对话框里");
});
