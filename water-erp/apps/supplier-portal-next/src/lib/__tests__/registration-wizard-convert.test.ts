/**
 * 转为正式供应商必须提供完整数据（2026-12-10 用户裁定）：:3004 转正不再用只收几项的小弹窗，
 * 改为复用正式注册向导——去掉「身份与账号」步（账号已在），其余五步同一套界面、同一套校验。
 * 向导与页面带路由和接口，跑不了行为测试，照本目录其它用例的做法：读源码、按代码行断言。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { stripComments } from "./helpers/strip-comments";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const flatOf = (src: string) => stripComments(src).replace(/\s+/g, " ");

const wizard = flatOf(read("../../components/registration/registration-wizard.tsx"));
const convertPage = flatOf(read("../../app/convert/page.tsx"));
const registerPage = flatOf(read("../../app/register/page.tsx"));
const dashboard = flatOf(read("../../app/(main)/dashboard/page.tsx"));
const api = flatOf(read("../api/supplier.ts"));
const constants = flatOf(read("../../constants/supplier.ts"));

test("向导是共用组件：注册页与转正页各自以模式挂载", () => {
  assert.ok(wizard.includes("export function RegistrationWizard({ mode = \"register\" }"), "向导带 mode 属性");
  assert.ok(registerPage.includes('<RegistrationWizard mode="register" />'), "注册页 = 注册模式");
  assert.ok(convertPage.includes('<RegistrationWizard mode="convert" />'), "转正页 = 转正模式");
  assert.ok(convertPage.includes("if (!ready)"), "转正页等登录态就绪再挂向导（草稿键依赖用户编号）");
  assert.ok(wizard.includes('footExtra={isConvert ? <Link href="/dashboard" className="reg-foot-link">返回工作台</Link> : undefined}'), "转正模式页脚有返回工作台");
});

test("转正模式去掉「身份与账号」步：内部步骤序号与注册一致，只是不显示、不可达第 0 步", () => {
  assert.ok(wizard.includes("const FIRST_STEP = isConvert ? 1 : 0;"), "起始步按模式取");
  assert.ok(wizard.includes("useState(FIRST_STEP)"), "初始步 = FIRST_STEP");
  assert.ok(wizard.includes("steps={isConvert ? STEPS.slice(1) : STEPS}"), "步骤条转正少一步");
  assert.ok(wizard.includes("currentStep={step - FIRST_STEP}"), "步骤条当前步换算");
  assert.ok(wizard.includes("maxVisitedStep={maxVisitedStep - FIRST_STEP}"), "步骤条已访问步换算");
  assert.ok(wizard.includes("setStep(nextStep + FIRST_STEP)"), "点步骤条换算回内部序号");
  assert.ok(wizard.includes("Math.max(s - 1, FIRST_STEP)"), "上一步不越过转正的起始步");
  assert.ok(
    wizard.includes("const recoveredStep = Math.max(FIRST_STEP, Math.min(Number(d.step) || FIRST_STEP, STEPS.length - 1));"),
    "草稿恢复的步骤号以起始步为下限——转正没有第 0 步，缺步骤号时不能落到不渲染的面板",
  );
  assert.ok(wizard.includes("{!isConvert && ( <div className=\"reg-step-pane\" hidden={step !== 0}>"), "身份与账号面板转正不渲染");
});

test("上传走同一入口：注册用注册上传凭证，转正用登录态上传", () => {
  assert.ok(
    wizard.includes("if (!isConvert) return uploadRegistrationFile(file, category, regUploadCredentials());"),
    "注册模式走带凭证的注册上传口",
  );
  assert.ok(wizard.includes("return await uploadFile(file, category);"), "转正模式走登录态上传口");
  assert.ok(wizard.includes("upload={uploadMaterial}"), "上传组件接上传入口");
  assert.ok(!wizard.includes("credentials={regUploadCredentials()}"), "不再向下传注册上传凭证");
  assert.ok(wizard.includes("uploadMaterial(file, \"general\")"), "公司标志同走上传入口");
  assert.ok(wizard.includes("if (!(error instanceof SilentUploadError))"), "登录态上传自带失败提示——不二次弹「上传失败」");
});

test("转正预填：用临时注册时已有的企业信息、联系人、标签起底；主联系人手机号记作账号手机号", () => {
  assert.ok(wizard.includes("if (!isConvert || !convertProfile || showRecovery || convertFilledRef.current) return;"), "有未完成草稿时先让用户选，选了重新开始再起底");
  assert.ok(wizard.includes("applyCorrectionDraft(convertProfile); // 与补正回填同一套映射"), "起底复用补正回填的映射");
  assert.ok(
    wizard.includes("setConvertAccountPhone((convertProfile.contacts ?? []).find((c) => c.isPrimary)?.phone ?? \"\");"),
    "账号手机号取现有主要联系人",
  );
  assert.equal(wizard.split("convertFilledRef.current = true;").length - 1, 2, "置位两处：起底时、选了「继续填写」时");
  assert.ok(wizard.includes("convertFilledRef.current = true; // 选了「继续填写」：表单由草稿恢复，转正不再拿资料起底覆盖"), "继续填写草稿后不起底——否则刚恢复的草稿被资料覆盖");
  assert.ok(wizard.includes("if (convertTypedRef.current) {"), "没理提示直接开填的分支");
  assert.ok(wizard.includes('setBasic((b) => ({ ...b, name: b.name || convertProfile.name || "" }));'), "直接开填：只补只读的企业名称，不覆盖已输入的内容");
  assert.ok(wizard.includes("establishedDate: d.establishedDate ? String(d.establishedDate).slice(0, 10) : \"\""), "成立日期取日期段（资料接口回的是完整时间）");
  assert.ok(wizard.includes("const draftKey = isConvert ? `convert:${user?.id}` : (recoverableDraftKey ?? \"register:anonymous\");"), "转正草稿单独一套键，不与注册草稿串");
  assert.ok(wizard.includes('if (convertIneligible) { toast.warning("当前账号已是正式供应商，无需转正"); return; }'), "非临时供应商进转正页不许提交");
  assert.ok(wizard.includes('if (!user?.id || isConvert) return; // 转正页虽是登录态，但与游客注册草稿无关——不动它'), "转正页不执行「登录态清游客注册草稿」的隐私清理");
});

test("转正模式的企业名称锁定、自命中查重不走", () => {
  assert.ok(
    wizard.includes('{item("name", "公司名称", isConvert ? ( <> {inp(basic.name, () => {}, \"营业执照上的企业全称\", { disabled: true })} <p className=\"reg-field-helper\">企业名称取自临时注册信息，如需更正请在转正后通过资料变更</p> </> ) : ('),
    "企业名称只读并说明去向",
  );
  assert.ok(wizard.includes("{ onBlur: isConvert ? undefined : checkNameForCorrection }"), "公司名称失焦检测转正不走");
  assert.ok(wizard.includes("onBlur: isConvert ? undefined : checkCreditCode"), "信用代码失焦查重转正不走（必自命中）");
  assert.ok(wizard.includes("{ maxLength: 18, onBlur: isConvert ? undefined : checkLegalIdCard }"), "法人证号失焦查重转正不走");
});

test("联系人：转正时主要联系人手机号须与账号手机号一致", () => {
  assert.ok(wizard.includes("const accountPhone = isConvert ? convertAccountPhone : registrationPhone.trim();"), "比对基准按模式取");
  assert.ok(wizard.includes("if (!isConvert || accountPhone) { if (primaryContacts[0].phone.trim() !== accountPhone) {"), "取不到账号手机号时不硬拦，交后端判");
});

test("提交：转正走 convertToRegular、带版本号与六步完整载荷，成功回工作台", () => {
  assert.ok(wizard.includes("if (isConvert) { setLoading(true); try { await supplierApi.convertToRegular(buildConvertPayload());"), "转正提交分支");
  assert.ok(wizard.includes("schemaVersion: CONVERT_PAYLOAD_VERSION"), "载荷带版本号");
  assert.ok(wizard.includes("socialInsuranceHeadcount: Number(headcount.trim()),"), "参保人数入参");
  assert.ok(wizard.includes("bankAccounts: banks.filter((b) => b.accountName.trim() || b.bankName.trim() || b.bankBranch.trim() || b.accountNo.trim()).map("), "银行账户入参");
  assert.ok(wizard.includes("performances: perfs.filter((p) => !isPerfRowEmpty(p)).map("), "业绩入参（与注册同一套组装）");
  assert.ok(wizard.includes('draft.clearDraft(); toast.success("转正申请已提交，请等待审核"); router.push("/dashboard");'), "提交成功：清草稿、提示、回工作台");
  const convertAt = wizard.indexOf("if (isConvert) { setLoading(true); try { await supplierApi.convertToRegular(");
  const correctionAt = wizard.indexOf('if (correction.status === "RETURNED" && correction.token) {');
  const dupCheckAt = wizard.indexOf("const dup = await authApi.checkDuplicate({");
  assert.ok(convertAt > 0 && convertAt < correctionAt && convertAt < dupCheckAt, "转正分支在补正分支与注册查重之前——转正不进那两条路");
  assert.ok(wizard.includes('toast.success("注册申请已提交，请耐心等待采购中心审核（通常 3 个工作日内）");'), "注册提交成功的行为不变");
});

test("标题、按钮与页脚随模式切换", () => {
  assert.ok(wizard.includes("title={isConvert ? \"转为正式供应商\" : \"供应商正式注册\"}"), "标题");
  assert.ok(wizard.includes("subtitle={isConvert ? \"按正式注册口径补全完整资料，提交后由采购中心审核\" : \"分六步完成完整资料入库，提交后由采购中心审核\"}"), "副题");
  assert.ok(wizard.includes('"补正后重新提交" : isConvert ? "提交转正申请" : "提交注册申请"'), "提交按钮");
});

test("工作台：三个转正入口都去 /convert，旧弹窗整段移除", () => {
  assert.equal(dashboard.split("router.push(\"/convert\")").length - 1, 3, "三个入口");
  for (const remnant of ["convertDialog", "openConvertDialog", "submitConvert", "ConvertContact", "ConvertQual", "db-convert-hint"]) {
    assert.ok(!dashboard.includes(remnant), `旧弹窗残留：${remnant}`);
  }
  assert.ok(!dashboard.includes("supplierApi.convertToRegular("), "工作台不再直接调转正接口");
});

test("接口封装：转正入参类型是完整载荷", () => {
  assert.ok(api.includes("convertToRegular(data: ConvertToRegularPayload)"), "入参类型");
  assert.ok(api.includes("export interface ConvertToRegularPayload"), "载荷类型导出");
  for (const key of ["schemaVersion", "country", "region", "detailedAddress", "industry", "establishedDate", "registeredCapital", "companyProfile", "socialInsuranceHeadcount", "bankAccounts", "performances"]) {
    assert.ok(api.includes(`${key}`), `载荷类型含 ${key}`);
  }
  assert.ok(constants.includes("export const CONVERT_PAYLOAD_VERSION = 2;"), "版本号常量在 constants 单源（与后端同值）");
});
