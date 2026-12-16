/**
 * 企业信用步（2026-12-10 用户裁定）：注册向导五步变六步——「企业信用」插在「资质与业绩」
 * 之后、「确认提交」之前。必传三样材料（信用中国查询截图/纳税证明/社保缴纳证明）+ 社保参保
 * 人数必填正整数；两样选传（失信被执行人及严重违法失信查询截图/无重大违法记录声明函）。材料随资质列表
 * 落库（type=材料名，与法定代表人身份证同款轨），人数走 API 字段 socialInsuranceHeadcount。
 * 注册页带路由与接口，跑不了行为测试，照本目录其它用例的做法：读源码、按代码行断言。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { stripComments } from "./helpers/strip-comments";

const flat = stripComments(readFileSync(new URL("../../components/registration/registration-wizard.tsx", import.meta.url), "utf8")).replace(/\s+/g, " ");
const flatConstants = stripComments(readFileSync(new URL("../../constants/supplier.ts", import.meta.url), "utf8")).replace(/\s+/g, " ");

test("STEPS 六步：「企业信用」在「资质与业绩」之后、「确认提交」之前", () => {
  assert.ok(flat.includes('{ label: "企业信用", description: "信用与合规材料" }'), "新步骤条目");
  const iQual = flat.indexOf('label: "资质与业绩"');
  const iCredit = flat.indexOf('label: "企业信用"');
  const iConfirm = flat.indexOf('label: "确认提交"');
  assert.ok(iQual >= 0 && iCredit > iQual && iConfirm > iCredit, "顺序：资质与业绩 → 企业信用 → 确认提交");
  assert.ok(flat.includes("hidden={step !== 5}"), "确认提交面板随六步改为第 6 步");
  assert.ok(flat.includes("分六步完成完整资料入库"), "页头副题按六步表述");
});

test("validate 第 4 步：三必传材料逐项报错，社保参保人数必填正整数", () => {
  assert.ok(flat.includes("if (targetStep === 4) {"), "第 4 步校验块存在");
  assert.ok(
    flat.includes("CREDIT_REQUIRED_QUAL_TYPES.forEach((t) => { if (!creditUploads[t]) e[`credit-${t}`] = `请上传${t}`; });"),
    "三必传材料按材料名报「请上传××」",
  );
  assert.ok(flat.includes('e.headcount = "请填写社保参保人数"'), "参保人数空值文案");
  assert.ok(flat.includes('e.headcount = "社保参保人数须为正整数"'), "参保人数非正整数文案");
});

test("两条提交路：socialInsuranceHeadcount 与信用行并入 qualifications", () => {
  assert.ok(flat.includes("socialInsuranceHeadcount: Number(headcount.trim()),"), "注册路：正整数入参");
  assert.ok(
    flat.includes("socialInsuranceHeadcount: headcount.trim() ? Number(headcount.trim()) : undefined,"),
    "补正路：留空不带该字段",
  );
  assert.equal(
    flat.split("...[...CREDIT_REQUIRED_QUAL_TYPES, ...CREDIT_OPTIONAL_QUAL_TYPES].filter((t) => creditUploads[t])").length - 1,
    3,
    "注册、补正、转正（2026-12-10）三条提交路都在法定代表人身份证行之后并入信用材料行",
  );
});

test("草稿与补正/撤回回填：creditUploads / headcount 不丢", () => {
  assert.ok(flat.includes("creditUploads, headcount,"), "draftData 收录企业信用步状态");
  assert.ok(flat.includes("if (d.creditUploads) setCreditUploads(d.creditUploads);"), "草稿恢复回填上传映射");
  assert.ok(flat.includes("if (d.headcount) setHeadcount(d.headcount);"), "草稿恢复回填参保人数");
  assert.ok(
    flat.includes("if (d.socialInsuranceHeadcount != null) setHeadcount(String(d.socialInsuranceHeadcount));"),
    "补正/撤回回填参保人数",
  );
  assert.ok(
    flat.includes("const CREDIT_ALL: string[] = [...CREDIT_REQUIRED_QUAL_TYPES, ...CREDIT_OPTIONAL_QUAL_TYPES];"),
    "回填时信用类型全集",
  );
  assert.ok(
    flat.includes("qualRows.filter((q) => q !== legalQual && !CREDIT_ALL.includes(q.type))"),
    "资质行列表排除信用类型（企业信用步单独展示，不重复成行）",
  );
});

test("确认提交总览：企业信用段（参保人数 + 五样材料上传状态）", () => {
  assert.ok(flat.includes("<h4>企业信用</h4>"), "总览分段标题");
  assert.ok(flat.includes("<dt>社保参保人数</dt>"), "参保人数进总览");
  assert.ok(
    flat.includes('{t}{creditUploads[t] ? " · 已上传" : " · 未上传"}'),
    "五样材料逐项显示上传状态",
  );
});

test("常量单源（constants/supplier.ts）：四必传/一选传逐字正确，页面从单源引入", () => {
  assert.ok(
    flatConstants.includes("export const CREDIT_REQUIRED_QUAL_TYPES = ['信用中国查询截图', '纳税证明', '社保缴纳证明', '失信被执行人及严重违法失信查询截图'] as const;"),
    "必传四样（2026-12-11 用户裁定：失信被执行人及严重违法失信查询截图由选传改必传）",
  );
  assert.ok(
    flatConstants.includes("export const CREDIT_OPTIONAL_QUAL_TYPES = ['无重大违法记录声明函'] as const;"),
    "选传一样（无重大违法记录声明函改为勾选声明，上传件选传）",
  );
  assert.ok(flat.includes("CREDIT_REQUIRED_QUAL_TYPES, CREDIT_OPTIONAL_QUAL_TYPES"), "注册页从 constants 引入（不自建词表）");
});

test("无重大违法记录声明：这一步必须勾选，声明全文取自常量；上传件选传", () => {
  // 2026-12-11：承诺书不强制上传盖章件，改成勾选声明——同样有约束力、摩擦最小
  assert.ok(flatConstants.includes("export const CREDIT_COMMITMENT_TEXT ="), "声明全文在常量单源");
  assert.ok(
    flatConstants.includes("参加采购活动前三年内，在经营活动中没有重大违法记录，且未被列入失信被执行人、重大税收违法案件当事人名单、政府采购严重违法失信行为记录名单"),
    "声明内容对齐政府采购法第二十二条与财库〔2016〕125 号的三个名单",
  );
  assert.ok(flat.includes("const [creditDeclared, setCreditDeclared] = useState(false);"), "勾选状态");
  assert.ok(flat.includes('if (!creditDeclared) e.creditDeclared = "请勾选无重大违法记录声明";'), "未勾选不能进下一步");
  assert.ok(flat.includes("{CREDIT_COMMITMENT_TEXT}"), "页面展示的声明全文取自常量");
  assert.ok(flat.includes('aria-describedby="register-creditDeclared-error"') || flat.includes('id="register-creditDeclared"'), "勾选框有可定位的 id");
  assert.ok(flat.includes('信用与合规材料（以下四项必传）'), "必传块标题按四项表述");
  assert.ok(flat.includes('信用与合规材料（以下一项选传）'), "选传块标题按一项表述");
  assert.ok(flat.includes("四项材料、参保人数与无重大违法记录声明为必填项，声明函选传"), "小节提示");
});

test("材料说明：失信查询截图点明三个名单与查询网站", () => {
  assert.ok(
    flat.includes('失信被执行人及严重违法失信查询截图: "「信用中国」「中国政府采购网」查询结果：失信被执行人、重大税收违法案件当事人名单、政府采购严重违法失信行为记录名单",'),
    "失信查询截图的说明",
  );
  assert.ok(flat.includes('信用中国查询截图: "「信用中国」网站（creditchina.gov.cn）本企业信用信息查询结果",'), "信用中国截图的说明");
});
