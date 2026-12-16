/**
 * 供应商门户各页的字段名 = 注册向导的叫法（2026-12-10 用户裁定，与 :3005 同一批统一）。
 * 此前资料页与变更弹窗把同一字段叫成「企业类型 / 法定代表人 / 法定代表人身份证号 / 公司官网 / 手机号 / 职位」。
 * 页面带路由和接口，跑不了行为测试，照本目录其它用例的做法：读源码、按代码行断言。
 * 不在范围内：资质类型名「法定代表人身份证」（数据值）、入驻协议正文、登录/注册手机号（另一个概念）。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { stripComments } from "./helpers/strip-comments";

const flatOf = (src: string) => stripComments(src).replace(/\s+/g, " ");
const profile = flatOf(readFileSync(new URL("../../app/(main)/profile/page.tsx", import.meta.url), "utf8"));
const contacts = flatOf(readFileSync(new URL("../../components/profile/contacts.tsx", import.meta.url), "utf8"));
const wizard = flatOf(readFileSync(new URL("../../components/registration/registration-wizard.tsx", import.meta.url), "utf8"));

test("企业资料页：资料行与变更弹窗的字段名都是标准叫法（与注册向导逐字相同）", () => {
  for (const label of ["企业名称", "企业类型", "法定代表人", "法定代表人身份证号", "注册地址", "经营范围", "业务标签", "企业标志", "国别", "所属行政区域", "详细地址", "注册资本", "所属行业", "法定代表人联系电话", "公司邮箱", "公司官网地址", "成立日期", "企业简介", "社保参保人数"]) {
    assert.ok(profile.includes(`${label}"`), `变更弹窗字段名「${label}」`);
  }
  for (const label of ["企业类型", "法定代表人", "法定代表人身份证号", "国别", "所属行政区域", "注册资本", "所属行业", "成立日期", "法定代表人联系电话", "公司邮箱", "公司官网地址", "社保参保人数"]) {
    assert.ok(profile.includes(`{ label: "${label}",`), `资料行「${label}」`);
  }
  // 2026-12-11 字段叫法统一为标准叫法（参照营业执照字段名与政采平台注册项），不再沿用注册向导旧叫法
  assert.ok(!/"公司体制类型"|"法人姓名"|"公司官网"|"注册资金"|"所属的国民经济行业"|"企业注册成立日期"|"主要经营业务范围"|"公司标志"|"公司名称"/.test(profile), "资料页不再有旧叫法");
});

test("联系人：表头、编辑面板、校验提示都叫「联系电话 / 部门职务」", () => {
  assert.ok(contacts.includes(">联系电话</th>") && contacts.includes(">部门职务</th>"), "表头");
  assert.ok(contacts.includes('<label className="ct-panel-label">联系电话 <i>*</i></label>'), "面板标签");
  assert.ok(contacts.includes("请填写联系电话") && contacts.includes("联系电话格式不正确"), "校验提示");
  assert.ok(contacts.includes("请填写部门职务"), "部门职务校验提示");
  assert.ok(!/手机号|职位/.test(contacts), "联系人组件里不再出现「手机号 / 职位」");
});

test("注册向导：法定代表人信息的校验提示与标签同名", () => {
  assert.ok(wizard.includes('e.legalPerson = "请输入法定代表人姓名"'), "法定代表人");
  assert.ok(wizard.includes('e.legalPersonIdCard = "请输入法定代表人身份证号"'), "法定代表人身份证号");
  assert.ok(wizard.includes('e.legalPersonIdCard = "法定代表人身份证号须为 18 位"'), "格式提示");
  assert.ok(wizard.includes("aria-label={`联系人 ${i + 1} 联系电话`}"), "联系人电话的无障碍名称");
});
