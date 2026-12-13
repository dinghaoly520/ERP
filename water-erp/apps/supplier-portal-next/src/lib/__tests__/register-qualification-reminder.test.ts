/**
 * 资质材料软提醒（2026-12-10 用户裁定）：供应商常只上传营业执照、其余资质不上传，
 * 影响数据完整性——提交时若除营业执照外没有任何资质材料，先弹确认提醒，不硬拦：
 * 「仍要提交」放行继续提交流程，「去补充资质」跳回资质与履历步；关窗/遮罩视为不提交。
 * 注册与补正重提同一条提交路，都要经过提醒。区块提示同步改为「建议尽量上传」。
 * 注册页带路由与接口，跑不了行为测试，照本目录其它用例的做法：读源码、按代码行断言。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { stripComments } from "./helpers/strip-comments";

const src = readFileSync(new URL("../../components/registration/registration-wizard.tsx", import.meta.url), "utf8");
/** 去注释（共用的那一份）、连续空白并成一个空格——断言不受缩进影响 */
const flat = stripComments(src).replace(/\s+/g, " ");

test("提交闸：仅营业执照时先确认，位于协议检查之后、补正分支之前（注册与补正共用）", () => {
  assert.ok(
    flat.includes("const extraQuals = quals.filter((q, i) => i > 0 && (q.type || q.name.trim() || q.fileUrl || q.validFrom || q.validTo || q.attachments.length > 0));"),
    "除营业执照外的实填资质行判定（与提交载荷过滤同口径）",
  );
  assert.ok(flat.includes("if (!extraQuals.length && !(await askQualReminder())) return;"), "无额外资质 → await 软提醒，不确认不提交、确认则放行");
  const agreeAt = flat.indexOf("请先阅读并同意《供应商注册入驻协议》");
  const gateAt = flat.indexOf("if (!extraQuals.length");
  const correctionAt = flat.indexOf('if (correction.status === "RETURNED" && correction.token) {');
  assert.ok(agreeAt >= 0 && gateAt > agreeAt, "提醒在协议检查之后");
  assert.ok(correctionAt > gateAt, "提醒在补正分支之前——补正重提同样经过");
});

test("提醒弹窗：两键各归各位——仍要提交放行、去补充资质跳回资质步，关窗不提交", () => {
  assert.ok(flat.includes("function askQualReminder(): Promise<boolean>"), "resolver 模式的确认函数");
  assert.ok(flat.includes("qualReminderResolve.current?.(false);"), "二次提交先结算上一个为不提交");
  assert.ok(flat.includes('title="资质材料提醒"'), "弹窗标题");
  // 2026-12-10 企业信用步独立成步后措辞收窄：供应商在第 5 步传了信用材料，再被说「仅上传了营业执照」会困惑——专指资质材料
  assert.ok(flat.includes("资质材料目前仅有营业执照，资质不全将影响数据完整性与后续匹配。"), "正文专指资质材料、点名影响");
  assert.ok(!flat.includes("目前仅上传了营业执照"), "不再说「目前仅上传了营业执照」（会与独立的企业信用步打架）");
  assert.ok(flat.includes("建议在「资质与履历」中补充：资质证书、体系认证、代理证书、检验检测报告等材料。"), "正文给出补充指引");
  assert.ok(flat.includes("onClick={() => settleQualReminder(true)}>仍要提交</SpButton>"), "「仍要提交」放行（软按钮）");
  assert.ok(flat.includes("onClick={() => { setStep(3); settleQualReminder(false); }}>去补充资质</SpButton>"), "「去补充资质」为主按钮并跳回资质步");
  assert.ok(flat.includes("onClose={() => settleQualReminder(false)}"), "关窗/遮罩视为不提交");
});

test("资质区块提示：从「可自由添加」改为「建议尽量上传」", () => {
  assert.ok(
    flat.includes("营业执照必填；其余材料建议尽量上传（资质证书、体系认证、代理证书等），资质越全越有利于采购匹配与审核；每项均须上传文件"),
    "区块提示写明建议与收益",
  );
  assert.ok(!flat.includes("其余任意种类材料可自由添加"), "不再说「可自由添加」");
});
