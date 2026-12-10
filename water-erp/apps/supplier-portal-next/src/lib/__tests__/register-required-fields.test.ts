/**
 * 正式注册必填项口径（2026-12-09 用户裁定）：
 * - 企业信息：国别 / 所属行政区域 / 详细地址由选填改必填；
 * - 联系人：各项信息全部必填（性别、邮箱、部门职务不再选填）。
 * 注册页带路由与接口，跑不了行为测试，照本目录其它用例的做法：读源码、按代码行断言。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { stripComments } from "./helpers/strip-comments";

const src = readFileSync(new URL("../../components/registration/registration-wizard.tsx", import.meta.url), "utf8");
/** 去注释（共用的那一份）、连续空白并成一个空格——断言不受缩进影响 */
const flat = stripComments(src).replace(/\s+/g, " ");

test("企业信息：国别/所属行政区域/详细地址非空校验与必填标记", () => {
  assert.ok(flat.includes('if (!basic.country.trim()) e.country = "请输入国别";'), "国别非空校验");
  assert.ok(flat.includes('if (!basic.region.trim()) e.region = "请输入所属行政区域";'), "所属行政区域非空校验");
  assert.ok(flat.includes('if (!basic.detailedAddress.trim()) e.detailedAddress = "请输入详细地址";'), "详细地址非空校验");
  assert.ok(
    flat.includes('{item("country", "国别", inp(basic.country, (s) => setBasic((b) => ({ ...b, country: s })), "中国"), true)}'),
    "国别带必填标记（label 星号）",
  );
  assert.ok(
    flat.includes('{item("region", "所属行政区域", inp(basic.region, (s) => setBasic((b) => ({ ...b, region: s })), "如：四川省/成都市/双流区"), true)}'),
    "所属行政区域带必填标记",
  );
  assert.ok(
    flat.includes('{item("detailedAddress", "详细地址", inp(basic.detailedAddress, (s) => setBasic((b) => ({ ...b, detailedAddress: s })), "实际办公/经营详细地址"), true)}'),
    "详细地址带必填标记",
  );
});

test("联系人：性别/邮箱/部门职务非空校验，邮箱不再标「选填」", () => {
  assert.ok(flat.includes("if (!c.gender) e[`contact-${i}-gender`] = \"请选择性别\";"), "性别必选");
  assert.ok(flat.includes("if (!c.email.trim()) e[`contact-${i}-email`] = \"请输入邮箱\";"), "邮箱必填（先判空再判格式）");
  assert.ok(flat.includes("if (!c.position.trim()) e[`contact-${i}-position`] = \"请输入部门职务\";"), "部门职务必填");
  assert.ok(!flat.includes("邮箱（选填）"), "邮箱占位符不再写「选填」");
  assert.ok(flat.includes('placeholder="邮箱"'), "邮箱占位符改为「邮箱」");
  assert.ok(flat.includes("至少 1 个联系人，各项信息均必填"), "区块提示改为各项均必填");
  assert.ok(
    flat.includes('e.contacts = "请至少完整填写 1 个联系人（各项信息均必填）"'),
    "整表校验提示同步为各项均必填",
  );
  assert.ok(flat.includes("{c.email ? ` · ${c.email}` : \"\"}"), "确认提交的联系人行补显邮箱");
});
