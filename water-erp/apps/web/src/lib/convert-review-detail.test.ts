import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";
import { convertPayloadToView, isLegacyConvertPayload, summarizeConvertPayload } from "./convert-payload-view";

/**
 * 「资料变更」审批里的临时转正申请（2026-12-10 用户裁定「转为正式供应商就必须提供完整数据」）：
 * 转正载荷是完整口径后，审批人必须在通过前看到提交的全部资料——载荷映射成注册审批同一形状，
 * 走同一份分节组件（RegistrationMaterialSections），不另写一套展示。
 * 载荷到展示形状的映射是纯函数，按行为测；面板接线与分节单源读源码断言。
 */

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const flatOf = (src: string) => stripComments(src).replace(/\s+/g, " ");

const fullPayload = {
  schemaVersion: 2,
  enterpriseType: "有限责任公司", legalPerson: "张三", legalPersonIdCard: "5101**********1234",
  registeredAddress: "成都市高新区测试路 1 号", businessScope: "水利工程施工", creditCode: "91510100CNVERT0001",
  country: "中国", region: "四川省/成都市/高新区", detailedAddress: "测试详细地址 1 号", industry: "土木工程建筑业",
  establishedDate: "2001-01-01", registeredCapital: "5000万元", companyProfile: "主营水利工程施工。",
  logoUrl: "/api/upload/files/logo", legalPersonPhone: "139****0001", companyEmail: "c***@example.com", companyWebsite: "https://www.example.com",
  socialInsuranceHeadcount: 36, tags: ["工程施工", "勘测设计"],
  contacts: [{ name: "李四", gender: "男", phone: "138****0001", idCard: "5101**********2345", email: "l***@example.com", position: "工程部", isPrimary: true }],
  qualifications: [
    { type: "营业执照", name: "营业执照", fileUrl: "/api/upload/files/f-license", attachments: [] },
    { type: "法定代表人身份证", name: "张三·身份证扫描件（人像面）", fileUrl: "/api/upload/files/f-front", attachments: [{ name: "国徽面", url: "/api/upload/files/f-back" }] },
    { type: "信用中国查询截图", name: "信用中国查询截图", fileUrl: "/api/upload/files/f-c0", attachments: [] },
    { type: "资质证书", name: "水利水电工程施工总承包二级", fileUrl: "/api/upload/files/f-qual", attachments: [], validFrom: "2025-01-01", validTo: "2027-12-31" },
  ],
  bankAccounts: [{ accountName: "甲公司", bankName: "中国银行", bankBranch: "成都支行", accountNo: "6222***********0123", isDefault: true }],
  performances: [{
    projectName: "测试业绩", clientName: "测试业主", contractAmount: "940 万元", signDate: "2025-06-01", description: "供货",
    proofFiles: [{ name: "a.pdf", url: "/api/upload/files/a", kind: "contract_first" }, { name: "d.pdf", url: "/api/upload/files/d", kind: "payment" }],
  }],
};

test("完整载荷 → 注册审批同一展示形状（主档/联系人六项/资质含法人身份证正反面/银行账户/业绩）", () => {
  const w = convertPayloadToView(JSON.stringify(fullPayload))!;
  assert.ok(w, "完整载荷能映射");
  assert.equal(w.enterpriseType, "有限责任公司");
  assert.equal(w.country, "中国");
  assert.equal(w.region, "四川省/成都市/高新区");
  assert.equal(w.detailedAddress, "测试详细地址 1 号");
  assert.equal(w.industry, "土木工程建筑业");
  assert.equal(w.establishedDate, "2001-01-01");
  assert.equal(w.socialInsuranceHeadcount, 36);
  assert.equal(w.legalPersonPhone, "139****0001");
  assert.deepEqual(w.tags, ["工程施工", "勘测设计"]);
  assert.deepEqual(w.contacts, [{ id: "contact-0", name: "李四", gender: "男", phone: "138****0001", idCard: "5101**********2345", email: "l***@example.com", position: "工程部", isPrimary: true }]);
  assert.deepEqual(w.qualifications?.map((q) => q.type), ["营业执照", "法定代表人身份证", "信用中国查询截图", "资质证书"]);
  assert.deepEqual(w.qualifications?.[1].attachments, [{ name: "国徽面", url: "/api/upload/files/f-back" }]);
  assert.deepEqual(w.qualifications?.[3], { ...w.qualifications?.[3], validFrom: "2025-01-01", validTo: "2027-12-31" });
  assert.equal(w.bankAccounts?.[0].accountNo, "6222***********0123");
  assert.equal(w.performances?.length, 1);
  assert.equal(w.performances?.[0].proofFiles?.[1].kind, "payment");
  // 每行都有稳定的键（分节里作 React key）
  assert.ok(w.contacts?.every((c) => c.id) && w.qualifications?.every((q) => q.id) && w.bankAccounts?.every((b) => b.id) && w.performances?.every((p) => p.id), "各子表行带 id");
});

test("旧形状载荷（无版本号）与坏数据 → 不出完整分节，按旧摘要显示", () => {
  const legacy = JSON.stringify({ enterpriseType: "有限责任公司", legalPerson: "张三", contacts: [{ name: "李四", phone: "138****0001" }], qualifications: [], tags: [] });
  assert.equal(isLegacyConvertPayload(legacy), true, "旧形状可识别");
  assert.equal(convertPayloadToView(legacy), null, "旧形状没有完整数据，不出分节");
  assert.ok(summarizeConvertPayload(legacy).includes("旧版"), "旧形状摘要说明是旧版资料");
  assert.equal(convertPayloadToView("not-json"), null);
  assert.equal(convertPayloadToView(null), null);
  assert.equal(convertPayloadToView(JSON.stringify({ schemaVersion: 2 })), null, "带版本号但不是完整数据（审批会被后端拒）→ 不出分节");
});

test("完整载荷的摘要：联系人/资质/业绩人数项数", () => {
  const s = summarizeConvertPayload(JSON.stringify(fullPayload));
  assert.ok(s.includes("联系人 1 人") && s.includes("资质 4 项") && s.includes("业绩 1 项"), s);
});

test("审批面板：转正行可展开看资料，完整载荷走共用的注册资料分节", () => {
  const panel = flatOf(read("../components/supplier/change-review-panel.tsx"));
  assert.ok(panel.includes("convertPayloadToView(row.newValue)"), "载荷经映射函数转成展示形状");
  assert.ok(panel.includes("<RegistrationMaterialSections w={view} />"), "完整载荷走注册审批同一份分节");
  assert.ok(panel.includes("row.fieldName === 'convertToRegular' && ("), "只有转正行出查看入口");
  assert.ok(panel.includes("查看资料") && panel.includes("收起资料"), "展开/收起");
  assert.ok(panel.includes("isLegacyConvertPayload(row.newValue)"), "旧形状记录另有说明");
  assert.ok(panel.includes("colSpan={6}"), "资料占整行");
});

test("分节单源：注册审批与转正资料查看共用同一组件，注册审批弹窗里不再各写一份", () => {
  const modal = flatOf(read("../components/supplier/review-center-modal.tsx"));
  const sections = flatOf(read("../components/supplier/registration-material-sections.tsx"));
  assert.ok(modal.includes(") : <RegistrationMaterialSections w={full as SupplierWithParts} />}"), "注册审批引用共用分节");
  assert.ok(modal.includes("import { RegistrationMaterialSections, type SupplierWithParts } from './registration-material-sections';"), "从共用文件引入");
  assert.ok(sections.includes("export function RegistrationMaterialSections({ w }: { w: SupplierWithParts })"), "分节组件导出");
  for (const marker of ["企业信用", "项目业绩", "资质证照", "联系人", "银行账户", "法定代表人信息"]) {
    assert.ok(sections.includes(`rc-section-label">${marker}`) || sections.includes(`>${marker}<`), `分节里有「${marker}」`);
    assert.equal(modal.split(`rc-section-label">${marker}`).length - 1, 0, `注册审批弹窗不再自带「${marker}」节的实现`);
  }
});
