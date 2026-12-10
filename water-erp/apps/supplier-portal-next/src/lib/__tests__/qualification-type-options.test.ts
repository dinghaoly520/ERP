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
import { QUAL_TYPE_OPTIONS } from "../../constants/supplier";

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

test("三处消费面仍引用单一来源，不得自建词表", () => {
  const register = read("../../app/register/page.tsx");
  const dashboard = read("../../app/(main)/dashboard/page.tsx");
  const profile = read("../../components/profile/qualifications.tsx");
  assert.ok(register.includes('from "@/constants/supplier"') && register.includes("QUAL_TYPE_OPTIONS"), "注册页引用单源");
  assert.ok(dashboard.includes('from "@/constants/supplier"') && dashboard.includes("QUAL_TYPE_OPTIONS"), "转正弹窗引用单源");
  assert.ok(profile.includes('QUAL_TYPES = [...QUAL_TYPE_OPTIONS]'), "资质面板派生自单源");
  assert.ok(register.includes('QUAL_TYPE_OPTIONS.filter((t) => t !== "营业执照")'), "注册下拉排除固定首行的营业执照");
});
