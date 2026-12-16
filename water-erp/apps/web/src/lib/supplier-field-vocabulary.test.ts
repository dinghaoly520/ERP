import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 供应商字段叫法统一为标准叫法（2026-12-11 用户裁定，取代 12-10 的「以注册向导旧叫法为准」）。
 * 全链路核验实录：同一个字段在各页面各有一套同义叫法（公司体制类型 / 企业类型、法人姓名 / 法定代表人、
 * 企业注册成立日期 / 成立日期、注册资金 / 注册资本、所属的国民经济行业 / 所属行业、主要经营业务范围 / 经营范围、
 * 公司名称 / 企业名称…）。以营业执照字段名与政采平台注册项为准，:3005 的各展示面与注册向导、
 * :3004 企业资料、后端字段名表沿用同一套。
 * 页面带路由和接口，跑不了行为测试，照惯例读源码、按代码行断言（一律按原样子串匹配，不用正则）。
 * 不在范围内（不是页面字段名）：招标文书正文里的「法定代表人」、资质类型名「法定代表人身份证」、
 * 国资监管指标名（注册资金等是监管口径的指标名）、Excel 导入模板的列名、导出里的短表头（行业 / 电话）、
 * 助手工具的表头、归属公司与集团公司的「公司名称」（另一个概念）。
 */
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const src = (rel: string) => stripComments(read(rel));

const detail = src("../app/(main)/supplier/[id]/page.tsx");
const sections = src("../components/supplier/registration-material-sections.tsx");
const history = src("../components/supplier/approval-change-history.tsx");
const compare = src("../components/supplier/compare-panel.tsx");
const selection = src("../app/(main)/supplier/selection/page.tsx");
const repository = src("../app/(main)/supplier/repository/page.tsx");

const FILE: Record<string, string> = { detail, sections, history, compare, selection, repository };

/** 各展示面应当出现的标准叫法：[文件, 原样子串] */
const CANONICAL: Array<[string, string]> = [
  ["detail", "label: '企业类型'"],
  ["detail", "label: '法定代表人', value: supplier.legalPerson"],
  ["detail", '<FieldGroup label="法定代表人信息" />'],
  ["detail", '<InfoField label="法定代表人" value={supplier.legalPerson} />'],
  ["detail", '<InfoField label="成立日期"'],
  ["detail", '<InfoField label="所属行政区域"'],
  ["detail", '<InfoField label="公司官网地址"'],
  ["detail", "<th>联系电话</th>"],
  ["detail", "<th>部门职务</th>"],
  ["detail", "<th>客户名称</th>"],
  ["detail", ">法定代表人信息</"],
  ["detail", ">项目业绩</"],
  ["sections", ">法定代表人信息</"],
  ["sections", '<RCField k="法定代表人" v={w.legalPerson} />'],
  ["sections", '<RCField k="企业类型"'],
  ["sections", '<RCField k="成立日期"'],
  ["sections", '<RCField k="国别 / 所属行政区域"'],
  ["sections", '<RCField k="注册资本（万元）"'],
  ["sections", '<RCField k="所属行业"'],
  ["sections", ">客户：{p.clientName}</span>"],
  ["sections", ">项目业绩</"],
  ["history", '<SnapshotItem label="企业名称"'],
  ["history", '<SnapshotItem label="企业类型"'],
  ["history", '<SnapshotItem label="所属行业"'],
  ["history", '<SnapshotItem label="法定代表人"'],
  ["history", '<SnapshotItem label="法定代表人身份证号"'],
  ["history", '<SnapshotItem label="法定代表人联系电话"'],
  ["history", '<SnapshotItem label="注册资本"'],
  ["history", '<SnapshotItem label="所属行政区域"'],
  ["history", '<SnapshotItem label="成立日期"'],
  ["history", '<SnapshotItem label="公司官网地址"'],
  ["history", '<SnapshotItem label="经营范围"'],
  ["history", "项目业绩（{r.snapshot.performances.length}"],
  ["compare", 'label: "企业类型"'],
  ["compare", 'label: "法定代表人"'],
  ["compare", 'label: "注册资本"'],
  ["compare", 'label: "所属行政区域"'],
  ["compare", 'label: "所属行业"'],
  ["compare", 'label: "经营范围"'],
  ["selection", "['法定代表人', detailData.legalPerson]"],
  ["selection", "['法定代表人联系电话', detailData.legalPersonPhone]"],
  ["selection", "label === '法定代表人联系电话'"],
  ["selection", "['注册资本', detailData.registeredCapital]"],
  ["selection", "['所属行业', detailData.industry]"],
  ["selection", "['所属行政区域', detailData.region]"],
  ["selection", "['公司官网地址', detailData.companyWebsite]"],
  ["selection", "企业类型：${"],
  ["repository", ">企业类型</th>"],
  ["repository", "企业类型：</span>"],
  ["repository", ">企业名称</th>"],
];

/** 被取代的旧叫法，在这些文件的字段位置上不应再出现（原样子串） */
const GONE: Array<[string, string]> = [
  ["detail", "label: '公司体制类型'"],
  ["detail", "label: '法人姓名'"],
  ["detail", 'label="法人姓名"'],
  ["detail", 'label="企业注册成立日期"'],
  ["detail", 'label="行政区域"'],
  ["detail", 'label="公司官网"'],
  ["detail", "<th>联系方式</th>"],
  ["detail", "<th>职位</th>"],
  ["detail", "<th>业主/客户</th>"],
  ["detail", '<FieldGroup label="法人信息" />'],
  ["sections", 'k="企业注册成立日期"'],
  ["sections", 'k="国别 / 行政区域"'],
  ["sections", 'k="注册资金（万元）"'],
  ["sections", 'k="所属的国民经济行业"'],
  ["sections", 'k="法人姓名"'],
  ["sections", 'k="公司体制类型"'],
  ["sections", ">法人信息</"],
  ["sections", ">主体业绩</"],
  ["sections", ">业主："],
  ["history", 'label="公司体制类型"'],
  ["history", 'label="法定代表人姓名"'],
  ["history", 'label="法人身份证号"'],
  ["history", 'label="企业注册成立日期"'],
  ["history", 'label="注册资金"'],
  ["history", 'label="所属的国民经济行业"'],
  ["history", 'label="行政区域"'],
  ["history", 'label="公司官网"'],
  ["history", 'label="主要经营业务范围"'],
  ["history", 'label="公司名称"'],
  ["compare", 'label: "公司体制类型"'],
  ["compare", 'label: "法人姓名"'],
  ["compare", 'label: "注册资金"'],
  ["compare", 'label: "所属的国民经济行业"'],
  ["compare", 'label: "所属区域"'],
  ["compare", 'label: "主要经营业务范围"'],
  ["selection", "['法人姓名'"],
  ["selection", "['法人电话'"],
  ["selection", "['注册资金'"],
  ["selection", "['所属的国民经济行业'"],
  ["selection", "['所属区域'"],
  ["selection", "['公司官网'"],
  ["selection", "公司体制类型：${"],
  ["repository", ">公司体制类型</th>"],
  ["repository", "公司体制类型：</span>"],
  ["repository", ">公司名称</th>"],
];

test("各展示面的字段名 = 标准叫法（逐处）", () => {
  for (const [file, needle] of CANONICAL) assert.ok(FILE[file].includes(needle), `${file}：应有「${needle}」`);
});

test("被取代的旧叫法在这些文件的字段位置上不再出现", () => {
  for (const [file, needle] of GONE) assert.ok(!FILE[file].includes(needle), `${file}：仍有旧叫法「${needle}」`);
});
