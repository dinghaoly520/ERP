import assert from "node:assert/strict";
import { test } from "node:test";
import type { OpeningFieldDef } from "../opening-fields";
import {
  MAX_CUSTOM_FIELD_VALUE_LEN,
  buildSealedCustomFields,
  getDynamicOpeningFields,
  normalizeFormCustomFields,
  validateDynamicField,
} from "../submit-custom-fields";

const FIELDS: OpeningFieldDef[] = [
  { key: "amount", label: "报价", type: "text", required: true },
  { key: "period", label: "工期", type: "text", required: true },
  { key: "qualityTarget", label: "质量承诺", type: "text", required: true },
  { key: "bondStatus", label: "保证金", type: "select", options: ["已缴纳", "未缴纳"], required: true },
  { key: "projectManager", label: "项目经理", type: "text", required: true },
  { key: "warrantyMonths", label: "质保月数", type: "number", required: false },
  { key: "paymentTerms", label: "付款方式", type: "select", options: ["一次性付清", "按进度付款"], required: true },
];

test("getDynamicOpeningFields：过滤法定 4 键并保持配置顺序", () => {
  assert.deepEqual(getDynamicOpeningFields(null), []);
  assert.deepEqual(getDynamicOpeningFields({ fields: [] }), []);
  assert.deepEqual(
    getDynamicOpeningFields({ fields: FIELDS }).map((f) => f.key),
    ["projectManager", "warrantyMonths", "paymentTerms"],
  );
});

test("validateDynamicField：覆盖必填为空、选填为空、数字格式、下拉越界与超 200 字", () => {
  const reqText = FIELDS[4];
  const optNum = FIELDS[5];
  const reqSel = FIELDS[6];

  // 必填为空 → 阻断
  assert.deepEqual(validateDynamicField(reqText, "   "), {
    ok: false,
    blocking: true,
    detail: "未填写",
  });
  // 选填为空 → 提示不阻断
  assert.deepEqual(validateDynamicField(optNum, ""), {
    ok: false,
    blocking: false,
    detail: "未填写（选填）",
  });
  // 有效数字（含小数、负数）→ 通过
  assert.deepEqual(validateDynamicField(optNum, " 24.5 "), {
    ok: true,
    blocking: false,
    detail: "24.5",
  });
  assert.deepEqual(validateDynamicField(optNum, "-10"), {
    ok: true,
    blocking: false,
    detail: "-10",
  });
  // 非法数字（即使是选填，填了非法值也要阻断）
  const badNum = validateDynamicField(optNum, "两年");
  assert.equal(badNum.ok, false);
  assert.equal(badNum.blocking, true);
  assert.match(badNum.detail, /数字/);

  // 下拉选项合法与越界
  assert.deepEqual(validateDynamicField(reqSel, "按进度付款"), {
    ok: true,
    blocking: false,
    detail: "按进度付款",
  });
  const badSel = validateDynamicField(reqSel, "货到付款");
  assert.equal(badSel.ok, false);
  assert.equal(badSel.blocking, true);
  assert.match(badSel.detail, /可选项/);

  // 超 200 字 → 阻断
  const tooLong = validateDynamicField(reqText, "长".repeat(MAX_CUSTOM_FIELD_VALUE_LEN + 1));
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.blocking, true);
  assert.match(tooLong.detail, /200/);
});

test("buildSealedCustomFields：0 附加项返回 undefined（零漂移），有附加项全空返回 {}，有值仅保留非空并 trim", () => {
  const dynamic = getDynamicOpeningFields({ fields: FIELDS });
  // 0 附加项 → undefined（不写入 V3Fields.customFields，保持旧信封逐字节一致）
  assert.equal(buildSealedCustomFields([], { projectManager: "张三" }), undefined);
  // 有附加项但全部留空 → {}（非 undefined，用于开标解密后标记只读）
  assert.deepEqual(buildSealedCustomFields(dynamic, { projectManager: "   ", warrantyMonths: "" }), {});
  // 正常有值 → trim 且剥离未知键与空值
  assert.deepEqual(
    buildSealedCustomFields(dynamic, {
      projectManager: " 张三 ",
      warrantyMonths: " 24 ",
      paymentTerms: "",
      rogue: "应剥除",
    }),
    { projectManager: "张三", warrantyMonths: "24" },
  );
});

test("normalizeFormCustomFields：对 null/undefined/数组/非字符串值安全归一化", () => {
  assert.deepEqual(normalizeFormCustomFields(undefined), {});
  assert.deepEqual(normalizeFormCustomFields(null), {});
  assert.deepEqual(normalizeFormCustomFields(["a"]), {});
  assert.deepEqual(
    normalizeFormCustomFields({ a: "1", b: 2, c: null, d: "文本" }),
    { a: "1", d: "文本" },
  );
});
