/**
 * 资质类型词表扩容（2026-12-10 用户裁定：「现在的种类太少，必须继续增加品类」，
 * 点名高新技术企业）。词表仍以 constants/supplier 的 QUAL_TYPE_OPTIONS 为单一来源
 * （B3-1 口径），注册下拉 / 企业资料资质面板 / 临时转正弹窗三处只准引用不准自建；
 * 首行营业执照固定、其他收尾的顺序契约不变。API 侧 CreateQualificationDto.type
 * 为自由字符串（无白名单），新类型入库零后端改动。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { QUAL_TYPE_OPTIONS, INDUSTRY_GROUPS, recommendedQualTypesForIndustry, qualTypeSelectOptions } from "../../constants/supplier";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

test("词表扩容：点名的高新技术企业与各品类在列", () => {
  const mustHave = [
    "高新技术企业证书", // 2026-12-10 用户点名
    "专精特新中小企业", "专精特新小巨人企业", "科技型中小企业", "守合同重信用企业",
    "安全生产标准化证书", "工业产品生产许可证", "特种设备生产许可证", "道路运输经营许可证",
    "检验检测机构资质认定证书（CMA）", "实验室认可证书（CNAS）", "CCC 强制性产品认证", "绿色建材产品认证",
    "信息安全管理体系认证", "信息技术服务管理体系认证", "能源管理体系认证", "测量管理体系认证", "知识产权管理体系认证",
    "纳税信用等级证明", "审计报告", "银行资信证明",
  ];
  for (const t of mustHave) assert.ok(QUAL_TYPE_OPTIONS.includes(t as never), `缺少品类：${t}`);
  assert.ok(QUAL_TYPE_OPTIONS.length >= 30, `词表应扩到至少 30 项（现 ${QUAL_TYPE_OPTIONS.length}）`);
});

test("顺序契约：营业执照居首（注册首行锁定项）、其他收尾，旧 13 项一个不丢", () => {
  assert.equal(QUAL_TYPE_OPTIONS[0], "营业执照");
  assert.equal(QUAL_TYPE_OPTIONS[QUAL_TYPE_OPTIONS.length - 1], "其他");
  for (const t of ["资质证书", "代理证书", "授权委托书", "安全生产许可证", "质量管理体系认证", "环境管理体系认证", "职业健康安全管理体系认证", "检验检测报告", "荣誉证书", "税务登记证明", "社保缴纳证明"]) {
    assert.ok(QUAL_TYPE_OPTIONS.includes(t as never), `旧品类不得丢失：${t}`);
  }
  assert.ok(!QUAL_TYPE_OPTIONS.includes("信用评级" as never), "已废弃的「信用评级」不得回潮（B3-1）");
});

test("消费面仍引用单一来源，不得自建词表（2026-12-10 起转正复用注册向导，旧转正弹窗已删）", () => {
  const register = read("../../components/registration/registration-wizard.tsx");
  const dashboard = read("../../app/(main)/dashboard/page.tsx");
  const profile = read("../../components/profile/qualifications.tsx");
  assert.ok(register.includes('from "@/constants/supplier"') && register.includes("qualTypeSelectOptions"), "注册页引用单源");
  assert.ok(dashboard.includes('router.push("/convert")') && !dashboard.includes("QUAL_TYPE"), "工作台的转正入口去 /convert（复用注册向导），不再自带资质词表");
  assert.ok(profile.includes('QUAL_TYPES = [...QUAL_TYPE_OPTIONS]'), "资质面板派生自单源");
  assert.ok(register.includes('qualTypeSelectOptions(basic.industry, { excludeLicense: true })'), "注册下拉排除固定首行的营业执照");
});

test("下拉候选构造单源 qualTypeSelectOptions：行业推荐顶前标「推荐」、其余原序、全量不裁剪", () => {
  const vocab = QUAL_TYPE_OPTIONS as readonly string[];
  const opts = qualTypeSelectOptions("土木工程建筑业", { excludeLicense: true });
  assert.ok(opts.every((o) => o.label !== "营业执照"), "excludeLicense 时不含营业执照");
  assert.equal(opts.length, vocab.length - 1, "全量 33 项不裁剪");
  const rec = opts.filter((o) => o.badge === "推荐");
  assert.ok(rec.length >= 4, "建筑业推荐组在列");
  assert.equal(rec[0].label, "资质证书");
  assert.deepEqual(opts.slice(0, rec.length).map((o) => o.label), rec.map((o) => o.label), "推荐项排在最前");
  assert.ok(opts.slice(rec.length).every((o) => o.badge === undefined), "其余项无标记、按词表原序");
  const full = qualTypeSelectOptions(null);
  assert.equal(full.length, vocab.length, "未选行业=全量原序（含营业执照）");
  assert.ok(full.every((o) => o.badge === undefined), "未选行业无标记");
});

test("行业推荐（2026-12-10 用户裁定）：按国民经济行业门类给相关资质类型，仅排序不裁剪", () => {
  const recConstruction = recommendedQualTypesForIndustry("土木工程建筑业"); // E 建筑业
  assert.ok(recConstruction.includes("资质证书") && recConstruction.includes("安全生产许可证"), "建筑业推荐资质证书与安许");
  const recSoftware = recommendedQualTypesForIndustry("软件和信息技术服务业"); // I 门类
  assert.ok(recSoftware.includes("信息安全管理体系认证") && recSoftware.includes("高新技术企业证书") && recSoftware.includes("科技型中小企业"), "软件业推荐信息安全/高新/科技型");
  const recWater = recommendedQualTypesForIndustry("水利管理业"); // N 门类
  assert.ok(recWater.includes("检验检测机构资质认定证书（CMA）"), "水利环境推荐 CMA");
  const recRetail = recommendedQualTypesForIndustry("批发业"); // F 门类
  assert.ok(recRetail.includes("代理证书") && recRetail.includes("授权委托书"), "批发零售推荐代理/授权");
  assert.deepEqual(recommendedQualTypesForIndustry(""), [], "未选行业返回空=不平移顺序");
  assert.deepEqual(recommendedQualTypesForIndustry("不存在的行业"), [], "未知行业返回空");
  // 契约：每个门类的推荐项都必须在词表内、输出顺序与词表一致（顶前展示不乱序、不出现词表外类型）
  for (const g of INDUSTRY_GROUPS) {
    const rec = recommendedQualTypesForIndustry(g.items[0]);
    const vocab = QUAL_TYPE_OPTIONS as readonly string[];
    assert.equal(rec.filter((t) => !vocab.includes(t)).length, 0, `门类 ${g.category} 有推荐项不在词表内`);
    assert.deepEqual(rec, vocab.filter((t) => rec.includes(t)), `门类 ${g.category} 推荐项应按词表顺序`);
  }
});
