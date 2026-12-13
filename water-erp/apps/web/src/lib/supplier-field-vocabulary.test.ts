import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 供应商字段叫法统一为注册向导的叫法（2026-12-10 用户裁定）。
 * 全链路核验实录：同一个字段在各页面各有一套同义叫法（公司体制类型 / 企业类型、法人姓名 / 法定代表人、
 * 企业注册成立日期 / 成立日期、所属行政区域 / 行政区域 / 所属区域、注册资金 / 注册资本、联系电话 / 联系方式、
 * 部门职务 / 职位…）。以供应商填表时看到的注册向导为准，:3005 的各展示面沿用同一套。
 * 页面带路由和接口，跑不了行为测试，照惯例读源码、按代码行断言。
 * 不在范围内（不是页面字段名）：招标文书正文里的「法定代表人」、资质类型名「法定代表人身份证」、
 * 国资监管指标名、Excel 导出里的短表头（行业 / 电话）、助手工具的表头。
 */
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const src = (rel: string) => stripComments(read(rel));

const detail = src("../app/(main)/supplier/[id]/page.tsx");
const sections = src("../components/supplier/registration-material-sections.tsx");
const history = src("../components/supplier/approval-change-history.tsx");
const compare = src("../components/supplier/compare-panel.tsx");
const selection = src("../app/(main)/supplier/selection/page.tsx");
const repository = src("../app/(main)/supplier/repository/page.tsx");

/** (统一后的叫法, 被取代的同义叫法, 出现该字段的文件及其写法) */
const CASES: Array<[string, string, string, RegExp[]]> = [
  ["公司体制类型", "企业类型", "detail", [/label: '公司体制类型'/]],
  ["公司体制类型", "企业类型", "history", [/<SnapshotItem label="公司体制类型"/]],
  ["公司体制类型", "企业类型", "compare", [/label: "公司体制类型"/]],
  ["公司体制类型", "企业类型", "repository", [/<th[^>]*>公司体制类型<\/th>/, /公司体制类型：<\/span>/]],
  ["法人姓名", "法定代表人", "detail", [/label: '法人姓名'/, /<FieldGroup label="法人信息" \/>/, /<InfoField label="法人姓名"/]],
  ["法人姓名", "法定代表人", "history", [/<SnapshotItem label="法人姓名"/]],
  ["法人姓名", "法定代表人", "compare", [/label: "法人姓名"/]],
  ["法人姓名", "法定代表人", "selection", [/\['法人姓名', detailData\.legalPerson\]/]],
  ["法人身份证号", "法定代表人身份证号", "history", [/<SnapshotItem label="法人身份证号"/]],
  ["法人联系电话", "法人电话", "selection", [/\['法人联系电话', detailData\.legalPersonPhone\]/, /label === '法人联系电话'/]],
  ["企业注册成立日期", "成立日期", "detail", [/<InfoField label="企业注册成立日期"/]],
  ["企业注册成立日期", "成立日期", "sections", [/<RCField k="企业注册成立日期"/]],
  ["所属行政区域", "行政区域", "detail", [/<InfoField label="所属行政区域"/]],
  ["所属行政区域", "行政区域", "history", [/<SnapshotItem label="所属行政区域"/]],
  ["所属行政区域", "行政区域", "compare", [/label: "所属行政区域"/]],
  ["所属行政区域", "所属区域", "selection", [/\['所属行政区域', detailData\.region\]/]],
  ["国别 / 所属行政区域", "国别 / 行政区域", "sections", [/<RCField k="国别 \/ 所属行政区域"/]],
  ["注册资金", "注册资本", "history", [/<SnapshotItem label="注册资金"/]],
  ["注册资金", "注册资本", "compare", [/label: "注册资金"/]],
  ["注册资金", "注册资本", "selection", [/\['注册资金', detailData\.registeredCapital\]/]],
  ["所属的国民经济行业", "所属行业", "history", [/<SnapshotItem label="所属的国民经济行业"/]],
  ["所属的国民经济行业", "所属行业", "compare", [/label: "所属的国民经济行业"/]],
  ["所属的国民经济行业", "所属行业", "selection", [/\['所属的国民经济行业', detailData\.industry\]/]],
  ["公司名称", "企业名称", "history", [/<SnapshotItem label="公司名称"/]],
  ["公司名称", "企业名称", "repository", [/<th[^>]*>公司名称<\/th>/]],
  ["公司官网地址", "公司官网", "detail", [/<InfoField label="公司官网地址"/]],
  ["公司官网地址", "公司官网", "history", [/<SnapshotItem label="公司官网地址"/]],
  ["公司官网地址", "公司官网", "selection", [/\['公司官网地址', detailData\.companyWebsite\]/]],
  ["主要经营业务范围", "经营范围", "history", [/<SnapshotItem label="主要经营业务范围"/]],
  ["主要经营业务范围", "经营范围", "compare", [/label: "主要经营业务范围"/]],
];

const FILE: Record<string, string> = { detail, sections, history, compare, selection, repository };

test("各展示面的字段名 = 注册向导的叫法（逐处）", () => {
  for (const [canonical, _old, file, pats] of CASES) {
    for (const re of pats) assert.ok(re.test(FILE[file]), `${file}：应有「${canonical}」（${re}）`);
  }
});

test("被取代的同义叫法在这些文件的字段位置上不再出现", () => {
  /** 只查「当字段名用」的写法：属性 / 表头 / 元组首项 / 文案冒号后 */
  const gone: Array<[string, RegExp]> = [
    ["detail", /label: '企业类型'|label: '法定代表人'|label="法定代表人"|label="成立日期"|label="行政区域"|label="公司官网"|<th>联系方式<\/th>|<th>职位<\/th>|<th>客户<\/th>/],
    ["sections", /k="成立日期"|k="国别 \/ 行政区域"/],
    ["history", /label="企业类型"|label="法定代表人"|label="法定代表人身份证号"|label="成立日期"|label="注册资本"|label="所属行业"|label="行政区域"|label="公司官网"|label="经营范围"|label="企业名称"/],
    ["compare", /label: "企业类型"|label: "法定代表人"|label: "注册资本"|label: "所属行业"|label: "所属区域"|label: "经营范围"|label: "国民经济行业"/],
    ["selection", /\['法定代表人',|\['法人电话',|\['注册资本',|\['所属行业',|\['所属区域',|\['公司官网',|企业类型：\$\{/],
    ["repository", />企业类型<\/th>|企业类型：<\/span>|>企业名称<\/th>/],
  ];
  for (const [file, re] of gone) assert.ok(!re.test(FILE[file]), `${file}：仍有旧叫法（${re}）`);
});
