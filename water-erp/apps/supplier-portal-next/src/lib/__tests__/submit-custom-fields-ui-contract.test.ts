import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { canonicalJson, computeV3FieldsCommit, keyWrapJson, randomHex, sm4Encrypt } from "@water-erp/ukey";
import type { V3Fields } from "@water-erp/ukey";
import { unwrapSealedFields } from "../../utils/dual-v3-client";
import { stripComments } from "./helpers/strip-comments";

const readSrc = (rel: string): string => {
  const full = fileURLToPath(new URL(`../../${rel}`, import.meta.url));
  assert.ok(existsSync(full), `源码文件缺失：${rel}`);
  return stripComments(readFileSync(full, "utf8"));
};

test("提交页接线：消费动态唱标项、配置指纹与 OPENING_FIELD_CONFIG_CHANGED 自愈刷新", () => {
  const submit = readSrc("app/(main)/bids/[id]/submit/page.tsx");
  const dynComp = readSrc("components/dynamic-opening-fields.tsx");

  for (const token of [
    "getDynamicOpeningFields",
    "buildSealedCustomFields",
    "normalizeFormCustomFields",
    "openingFieldConfigHash",
    "OPENING_FIELD_CONFIG_CHANGED",
    "DynamicOpeningFieldsForm",
  ]) {
    assert.ok(submit.includes(token), `submit/page.tsx 应包含 ${token}`);
  }

  // 撤回重投提示与数字附加项防步进处理
  assert.ok(
    dynComp.includes("标书文件与附加唱标项需重新选择和填写"),
    "动态唱标项组件应在撤回重投且有附加项时提示「标书文件与附加唱标项需重新选择和填写」",
  );
  assert.ok(
    dynComp.includes("b-inp-no-spin") && dynComp.includes("ignoreStepKeys"),
    "数字型附加唱标项应使用 b-inp-no-spin 与 ignoreStepKeys",
  );
});

test("dual-v3-client.unwrapSealedFields：解封含 customFields 的 V3Fields 完整保留 customFields 且 fieldsCommit 闭环一致", async () => {
  const fields: V3Fields = {
    price: "153.95",
    amountUnit: "万元",
    currency: "CNY",
    deliveryPeriod: "90日历天",
    qualityCommitment: "一次验收合格",
    customFields: {
      projectManager: "张三",
      warrantyMonths: "24",
    },
  };
  const nonce = randomHex(16);
  const dekF = { keyHex: randomHex(16), ivHex: randomHex(16) };
  const utf8Hex = (s: string) =>
    Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, "0")).join("");
  const cipher = sm4Encrypt(dekF.keyHex, dekF.ivHex, utf8Hex(canonicalJson({ fields, nonce })));

  const unwrapped = await unwrapSealedFields(keyWrapJson(dekF), { cipher });
  assert.deepEqual(unwrapped.fields, fields);
  assert.equal(unwrapped.nonce, nonce);
  assert.equal(
    await computeV3FieldsCommit(unwrapped.fields, unwrapped.nonce),
    await computeV3FieldsCommit(fields, nonce),
  );
});
