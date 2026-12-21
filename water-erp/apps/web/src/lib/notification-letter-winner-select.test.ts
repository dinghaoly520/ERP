import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/** 通知书中标人选择化＋批量连发＋公告优先带入（spec 2026-12-21-notification-letter-winner-select-design）
 *  的读源码绊线。 */
const read = (p: string) => stripComments(readFileSync(new URL(p, import.meta.url), "utf8"));
const dialog = read("../components/tender-write/notification-letter-dialog.tsx");

test("公告优先链：loadWinnerOptions 先 getPublicityStatus（winners），回退评标结果 filter(winner)", () => {
  assert.ok(dialog.includes("const loadWinnerOptions = async"), "函数存在");
  assert.ok(/loadWinnerOptions[\s\S]{0,600}getPublicityStatus/.test(dialog), "先读公示状态（公告公示口径 winners）");
  assert.ok(/loadWinnerOptions[\s\S]{0,1200}evaluationResults[\s\S]{0,200}filter\(\(r\) => r\.winner\)/.test(dialog), "回退评标结果 winner 过滤");
});

test("字段选择化：winnerName 随 winnerOptions 出 select（原生）、选中联动金额；无集合回退文本；chip 块已删", () => {
  assert.ok(/const fields = useMemo/.test(dialog), "fields 改为 useMemo（随 winnerOptions 计算）");
  assert.ok(/winnerOptions\.length > 0\s*\?\s*\{\s*key: "winnerName"[\s\S]{0,200}type: "select"/.test(dialog), "有集合时 winnerName 为 select");
  assert.ok(dialog.includes('placeholder: "中标人名称"'), "无集合回退文本输入（placeholder 仍在）");
  assert.ok(/field\.key === "winnerName"[\s\S]{0,300}pickWinner/.test(dialog), "选中联动 pickWinner 回填金额");
  assert.ok(!dialog.includes("多家并列中标（{winnerOptions.length} 家）"), "旧 chip 块锚点已删");
  // 终审 F1（2026-12-21 用户裁定 a）：有集合时「中标金额（元）」锁定——批量发出取的就是集合各家金额，
  // 可编辑只会造成「改了、预览可见、实际被丢弃」；无集合（独立编制入口）保持可编辑
  assert.ok(
    /winnerOptions\.length > 0\s*\?\s*\{\s*key: "winnerPrice" as const,[^}]*readOnly: true\s*\}/.test(dialog),
    "有集合时 winnerPrice 配置携带 readOnly: true（与大写同款只读渲染路径）",
  );
  assert.ok(
    /:\s*\{\s*key: "winnerPrice" as const,(?![^}]*readOnly)[^}]*\},/.test(dialog),
    "无集合回退分支（else）不带 readOnly，金额仍可编辑",
  );
});

test("公告优先链守卫（Task 2 评审补充）：公告先于评标回退、非 winner 顶替已移除、家数文案", () => {
  const fnStart = dialog.indexOf("const loadWinnerOptions");
  assert.ok(fnStart >= 0, "loadWinnerOptions 存在");
  const region = dialog.slice(fnStart, fnStart + 1500);
  assert.ok(region.indexOf("getPublicityStatus") >= 0 && region.indexOf("getBidProjectDetail") >= 0, "两源都在函数域内");
  assert.ok(region.indexOf("getPublicityStatus") < region.indexOf("getBidProjectDetail"), "公告先于评标回退");
  assert.ok(!dialog.includes("evaluationResults?.[0]"), "非 winner 第一名顶替已移除");
  assert.ok(dialog.includes("默认选中第一家"), "公告带入提示含家数语义");
});

test("批量连发：清单状态规则接入 mergeDeliveryState；逐家循环失败续发＋结束汇总；已签收不可选", () => {
  assert.ok(dialog.includes("mergeDeliveryState"), "接入清单合并纯函数");
  assert.ok(dialog.includes("getAwardLetterStatus"), "拉取送达/签收记录");
  assert.ok(/deliverOne[\s\S]{0,800}exportNotificationLetter/.test(dialog), "逐家函数含生成 docx");
  assert.ok(/for \(const .+ of .*\) \{[\s\S]{0,600}try \{[\s\S]{0,600}deliverOne/.test(dialog), "循环逐家、每家独立 try");
  assert.ok(dialog.includes("失败续发"), "失败继续下一家的注释/语义存在");
  assert.ok(/成功 \$\{.*\} 家/.test(dialog), "结束汇总（成功 N 家）");
  assert.ok(dialog.includes("已签收，不可重发"), "已签收行置灰说明");
  assert.ok(dialog.includes("该家中标金额缺失"), "金额缺失该家记失败跳过（用户裁定）");
  assert.ok(dialog.includes("refreshBatch"), "失败后刷新清单共用助手（重试只发失败家）");
});
