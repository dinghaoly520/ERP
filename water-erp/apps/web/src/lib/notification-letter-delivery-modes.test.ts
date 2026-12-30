import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/** 通知书入口两轨改造（spec 2026-12-21-notification-letter-delivery-modes-design）：
 *  系统录入＋文件递送两卡、审批表提取轨清零、文件递送页逐家上传定向发出、工具栏独立入口下线。 */
const read = (p: string) => stripComments(readFileSync(new URL(p, import.meta.url), "utf8"));
const dialog = read("../components/tender-write/notification-letter-dialog.tsx");
const announcementApi = read("./api/announcement.ts");
const tenderWritePage = read("../app/(main)/tender-write/page.tsx");

test("入口步两卡：系统录入（副行用户口述句）＋文件递送", () => {
  assert.ok(dialog.includes("系统录入"), "系统录入卡");
  assert.ok(dialog.includes("按项目数据与评标结果（第一中标候选人）直接生成，无需上传文件"), "系统录入副行文案");
  assert.ok(dialog.includes("文件递送"), "文件递送卡");
});

test("审批表提取轨清零", () => {
  assert.ok(!dialog.includes("上传定标审批表"), "旧卡标题已删");
  assert.ok(!dialog.includes("正在识别定标审批表"), "旧 loading 文案已删");
  assert.ok(!dialog.includes("extractNotificationData"), "弹窗不再调提取");
  assert.ok(!dialog.includes("aiIdentifyField"), "逐字段 AI 识别（依赖提取文本）已删");
  assert.ok(!announcementApi.includes("extractNotificationData"), "lib 孤儿函数已删");
});

test("文件递送页：公示状态＋逐家行＋「校验→FileAsset→挂定标步骤→定向发出」链＋已签收置灰", () => {
  assert.ok(dialog.includes('step === "deliver"'), "deliver 步分支");
  assert.ok(/type Step = "upload" \| "edit" \| "publish" \| "deliver";/.test(dialog), "Step 类型含 deliver");
  assert.ok(dialog.includes("validateAwardLetterFile"), "文件校验前置");
  assert.ok(dialog.includes("uploadFile(file, 'contract_document')"), "登记发出用 FileAsset");
  assert.ok(/uploadProjectStageAttachment\(p\.id, 'AWARD_DECISION'/.test(dialog), "挂定标步骤附件");
  assert.ok(/deliverAwardLetter\(bp\.id,[\s\S]{0,300}letterAssetId: asset\.id/.test(dialog), "定向发出带文件");
  assert.ok(/disabled=\{r\.disabled \|\| deliverBusyId !== null\}/.test(dialog), "已签收或任一行发出中时输入锁闭（防同文件双发）");
  assert.ok(dialog.includes("winnersLoaded"), "winner 集合加载落定标记（空态防加载窗口误报）");
});

test("工具栏独立入口下线：tender-write 页不再有公告/通知书两枚按钮与挂载", () => {
  assert.ok(!tenderWritePage.includes("NotificationHubDialog"), "通知书 hub 挂载已删");
  assert.ok(!tenderWritePage.includes("setShowNotificationDialog"), "通知书按钮已删");
  assert.ok(!tenderWritePage.includes("setShowAnnouncementDialog"), "公告按钮已删");
});

test("向导壳对齐（2026-12-21 用户裁定「与中标公告完全一样」）：近全屏大壳＋头部步骤指示", () => {
  assert.ok(dialog.includes("fixed inset-0 z-[500]"), "近全屏壳（向导同款 z-[500]）");
  assert.ok(dialog.includes("rounded-[28px]"), "28px 圆角瓷面面板");
  assert.ok(dialog.includes("选择方式"), "步骤指示：选择方式");
  assert.ok(dialog.includes("内容编辑"), "步骤指示：内容编辑");
  assert.ok(dialog.includes("发布配置"), "步骤指示：发布配置");
});

test("编辑页对齐公告编辑器：填写进度条＋还差 N 项＋hairline 字段行＋方形徽标", () => {
  assert.ok(dialog.includes("还差"), "还差 N 项文案");
  assert.ok(dialog.includes("progressPercent"), "进度条百分比");
  assert.ok(dialog.includes("border-b border-[oklch(0.6_0.04_258_/_0.12)] py-3.5"), "字段行 hairline 分割");
  assert.ok(dialog.includes("rounded-[5px] px-2 py-0.5"), "状态徽标对齐公告款（rounded-[5px]）");
  assert.ok(!dialog.includes("rounded-full px-2 py-0.5"), "旧圆胶囊徽标已删");
});

test("文件递送页列表化（2026-12-21 优化）：紧凑公示条＋单容器列表（表头＋hairline 行＋四列对齐）", () => {
  assert.ok(dialog.includes("送达状态"), "表头含「送达状态」列");
  assert.ok(/grid-cols-\[minmax\(0,1fr\)/.test(dialog), "四列 grid 对齐（名称弹性列）");
  assert.ok(dialog.includes("tabular-nums"), "金额等数值 tabular-nums 对齐");
});

test("台账删除（2026-12-21 用户指令）：弹窗零台账痕迹＋两个死件文件已删＋lib 孤儿函数已删", () => {
  assert.ok(!dialog.includes("台账"), "弹窗源码不含「台账」");
  assert.ok(!dialog.includes("exportNotificationLedger"), "导出调用已删");
  assert.ok(!dialog.includes("LedgerPreview"), "台账预览组件已删");
  assert.ok(!announcementApi.includes("exportNotificationLedger"), "lib 孤儿函数已删");
  assert.ok(!existsSync(new URL("../components/tender-write/ledger-preview-dialog.tsx", import.meta.url)), "台账预览弹窗文件已删");
  assert.ok(!existsSync(new URL("../components/tender-write/notification-hub-dialog.tsx", import.meta.url)), "通知书 hub（台账中枢）文件已删");
});

test("模板外字段删除（2026-12-22 用户指令）：字段清单＝模板填写项", () => {
  for (const gone of ["类别", "所属项目", "采购方式", "需求部门", "最高限价（元）", "备注"]) {
    assert.ok(!dialog.includes(`label: "${gone}"`), `模板外字段「${gone}」已删`);
  }
  for (const need of ["项目名称", "中标人名称", "中标金额（元）", "中标金额（大写）", "联系人", "联系电话", "联系邮箱", "落款日期"]) {
    assert.ok(dialog.includes(`label: "${need}"`), `模板字段「${need}」仍在`);
  }
  assert.ok(!dialog.includes("projectSelectOptions"), "归属项目支撑已随字段下线");
});

test("联系人按钮统一（2026-12-22）：与采购文件编写/公告编写同款 chip", () => {
  assert.ok(/tender-action-chip tender-action-chip--primary/.test(dialog), "同款 chip 类");
  assert.ok(/<Users size=\{14\}[^>]*>\s*联系人/.test(dialog), "Users 图标＋文字标签");
});

test("发布预览多家切换（2026-12-21 用户指令）：预览栏头下拉切换当前编制家", () => {
  assert.ok(dialog.includes('aria-label="切换预览的中标人"'), "切换器存在");
  assert.ok(/winnerOptions\.length > 1 && \([\s\S]{0,400}<NeuSelect/.test(dialog), "多家才出下拉");
});

test("中标人下拉弹层不遮触发框（2026-12-22 用户裁定）：NeuSelect 替代原生 select（公告 2026-12-04 同款先例）", () => {
  assert.ok(dialog.includes("<NeuSelect"), "NeuSelect 接入");
  assert.ok(!/field\.type === "select" \? \([\s\S]{0,200}<select/.test(dialog), "select 分支不再用原生 select");
});
