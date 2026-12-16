import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 注册新增第 5 步「企业信用」（2026-12-10 用户裁定）在 :3005 的联动：
 * - 五类材料以资质行落库（SupplierQualification.type=材料名）：信用中国查询截图/纳税证明/社保缴纳证明
 *   必传 + 失信被执行人及严重违法失信查询截图/无重大违法记录声明函选传；审核中心把它们从「资质证照」拆出到
 *   独立「企业信用」节（与「法定代表人身份证」拆出归法定代表人信息节同款）；
 * - 「社保参保人数」随材料出在「企业信用」节（审批展示与注册填报同构——注册时它就在这一步），
 *   不混进「企业信息」节；供应商库详情的基本信息、审批留痕快照同步带出；
 * - 字段类型落在 @water-erp/shared 的 Supplier 接口（类型单一来源，web 的 lib/types.ts 只是转出），
 *   审核中心不再本地扩展。
 * 弹窗与页面带路由和接口，跑不了行为测试，照惯例读源码、按代码行断言。
 */

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const flatOf = (src: string) => stripComments(src).replace(/\s+/g, " ");

""// 2026-12-10 分节抽成共用组件 registration-material-sections（注册审批与转正资料查看共用）
const modal = flatOf(read("../components/supplier/registration-material-sections.tsx"));
const reviewModal = flatOf(read("../components/supplier/review-center-modal.tsx"));
const detail = flatOf(read("../app/(main)/supplier/[id]/page.tsx"));
const history = flatOf(read("../components/supplier/approval-change-history.tsx"));
const sharedTypes = flatOf(read("../../../../packages/shared/src/types.ts"));

test("企业信用材料五类常量在模块顶层，逐字列出", () => {
  const decl = "const CREDIT_QUAL_TYPES = ['信用中国查询截图', '纳税证明', '社保缴纳证明', '失信被执行人及严重违法失信查询截图', '无重大违法记录声明函'];";
  assert.ok(modal.includes(decl), "模块顶层有 CREDIT_QUAL_TYPES 五类逐字常量");
  assert.ok(modal.indexOf(decl) < modal.indexOf("export function RegistrationMaterialSections"), "常量声明在分节组件之前（模块顶层）");
  assert.ok(reviewModal.includes(") : <RegistrationMaterialSections w={full as SupplierWithParts} />}"), "注册审批弹窗引用共用分节");
});

test("资质行拆分：信用材料进 creditQuals，otherQuals 同时排除信用类型与法人身份证行", () => {
  assert.ok(modal.includes("const creditQuals = quals.filter(q => CREDIT_QUAL_TYPES.includes(q.type));"), "creditQuals 按五类常量筛");
  assert.ok(
    modal.includes("const otherQuals = quals.filter(q => q !== legalIdQual && !CREDIT_QUAL_TYPES.includes(q.type));"),
    "otherQuals 排除法人身份证行与信用类型",
  );
});

test("「企业信用」节位于「资质证照」之后、「项目业绩」之前，含空态与必传提示", () => {
  const iQu = modal.indexOf("资质证照");
  const iCredit = modal.indexOf("企业信用");
  const iPerf = modal.indexOf("项目业绩");
  assert.ok(iQu !== -1 && iCredit !== -1 && iPerf !== -1, "三个节的文案都在");
  assert.ok(iQu < iCredit, "企业信用节在资质证照节之后");
  assert.ok(iCredit < iPerf, "企业信用节在项目业绩节之前");
  assert.ok(modal.includes("未提交企业信用材料"), "空态文案「未提交企业信用材料」");
  assert.ok(modal.includes("信用中国查询截图、纳税证明、社保缴纳证明为注册必传项"), "必传提示文案");
});

test("「社保参保人数」出在企业信用节内（不混进企业信息节）", () => {
  const field = '<RCField k="社保参保人数" v={w.socialInsuranceHeadcount != null ? String(w.socialInsuranceHeadcount) : undefined} />';
  assert.equal(modal.split(field).length - 1, 1, "人数字段恰好一处");
  const iCredit = modal.indexOf('rc-section-label">企业信用');
  const iField = modal.indexOf(field);
  const iEmpty = modal.indexOf("未提交企业信用材料");
  assert.ok(iCredit !== -1 && iField > iCredit && iField < iEmpty, "位置：企业信用节标题之后、材料列表之前");
});

test("字段类型落在 @water-erp/shared 的 Supplier 接口（单一来源），审核中心不再本地扩展", () => {
  const iSupplier = sharedTypes.indexOf("export interface Supplier {");
  const iContact = sharedTypes.indexOf("export interface SupplierContact {");
  const iField = sharedTypes.indexOf("socialInsuranceHeadcount?: number | null;");
  assert.ok(iSupplier !== -1 && iField > iSupplier && iField < iContact, "shared Supplier 接口含 socialInsuranceHeadcount");
  assert.equal(modal.split("socialInsuranceHeadcount?: number | null;").length - 1, 0, "审核中心不再本地声明该字段");
});

test("供应商库详情基本信息与审批留痕快照带出社保参保人数", () => {
  assert.ok(
    detail.includes('<InfoField label="社保参保人数" value={supplier.socialInsuranceHeadcount != null ? String(supplier.socialInsuranceHeadcount) : null} />'),
    "库详情基本信息",
  );
  assert.ok(
    history.includes('<SnapshotItem label="社保参保人数" value={r.snapshot.socialInsuranceHeadcount != null ? String(r.snapshot.socialInsuranceHeadcount) : undefined} />'),
    "审批留痕快照",
  );
});
