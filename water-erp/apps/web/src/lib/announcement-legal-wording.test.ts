import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 法定文书口径在工作台镜像面的落点（2026-12-14 用户裁定，术语基线第 8 节；
 * docs/术语巡查-2026-12/文书落地-公告与通知书.md）：预览、表单与导出模板（apps/api/模板文件）
 * 逐字对应——这里守住「所见与所导相符」，模板侧由 api 的 tender-write spec 读真实模板守。
 * 读源码守卫：镜像面的词被改回旧说法即红。
 */

const read = (p: string) =>
  stripComments(readFileSync(new URL(p, import.meta.url), "utf8"));

const preview = read("../components/tender-write/announcement-preview-document.tsx");
/** 注释里的过期说明另读原文核（上面 read 已去注释） */
const previewRaw = readFileSync(new URL("../components/tender-write/announcement-preview-document.tsx", import.meta.url), "utf8");
const letterDialog = read("../components/tender-write/notification-letter-dialog.tsx");
const ledgerDialog = read("../components/tender-write/ledger-preview-dialog.tsx");
const filingDialog = read("../components/projects/direct-filing-dialog.tsx");
const templates = read("./tender-write/announcement-templates.ts");
const dialog = read("../components/tender-write/announcement-dialog.tsx");

/** 取 [起标记, 止标记) 之间的源码段（去注释后）——断言落在具体组件内，不受别的组件同词干扰 */
function block(src: string, startMarker: string, endMarker: string): string {
  const s = src.indexOf(startMarker);
  assert.ok(s >= 0, `缺少起始标记 ${startMarker}`);
  const e = src.indexOf(endMarker, s + startMarker.length);
  assert.ok(e > s, `缺少结束标记 ${endMarker}`);
  return src.slice(s, e);
}

const invitedPreview = block(preview, "function InvitedOrInternalBiddingAnnouncementPreview", "function SingleSourceAnnouncementPreview");
const failedPreview = block(preview, "function FailedBidAnnouncementPreview", "function WinningBidAnnouncementPreview");
const winningPreview = block(preview, "function WinningBidAnnouncementPreview", "const CHANGE_ADDENDUM_LABELS");
const changeAddendumPreview = block(preview, "const CHANGE_ADDENDUM_LABELS", "export function AnnouncementPreviewDocument");
const previewEntry = preview.slice(preview.indexOf("export function AnnouncementPreviewDocument"));

test("中标公告预览：标题中标公告、五六节去重、第七节公示期、第八节补异议渠道，列举句「中标人为」", () => {
  assert.ok(winningPreview.includes("中标公告"), "标题「中标公告」");
  assert.ok(!winningPreview.includes("中标公示"), "旧标题「中标公示」不得残留");
  assert.ok(winningPreview.includes("五、评审排序"), "第五节「评审排序」");
  assert.ok(!winningPreview.includes("中标候选人公示信息"), "定标前候选人公示节名不得残留");
  assert.ok(winningPreview.includes("六、中标结果"), "第六节「中标结果」");
  assert.ok(!winningPreview.includes("中标结果公示信息"), "旧第六节名不得残留");
  assert.ok(!winningPreview.includes("现将本次项目的中标结果公示如下"), "与第五节重复的引导句不得残留");
  assert.equal(winningPreview.split("的中标人为").length - 1, 2, "列举句单家/多家两处均为「中标人为」");
  assert.ok(!winningPreview.includes("的中标单位为"), "旧句「中标单位为」不得残留");
  assert.ok(winningPreview.includes("七、公示期："), "第七节「公示期」");
  assert.ok(!winningPreview.includes("中标候选人公示期限"), "旧「中标候选人公示期限」不得残留");
  // 第八节标题（2026-12-16 终审：模板 #32 双「及」改顿号）
  assert.ok(winningPreview.includes("八、提出异议的渠道、方式及监督举报"), "第八节「提出异议的渠道、方式及监督举报」");
  assert.ok(!winningPreview.includes("渠道和方式及"), "旧标题「渠道和方式及」不得残留");
  // 第八节异议句按方式取词（2026-12-16 终审：基线第 2 节「响应方／发起方」）——与导出端 tender-write.template.ts 同口径
  assert.ok(
    winningPreview.includes('const objectionParty = isLegalTender ? "投标人或者其他利害关系人" : isNonTender ? "供应商或者其他利害关系人" : "投标人（供应商）或者其他利害关系人";'),
    "异议句的响应方三分支：招标投标人／非招标供应商／未带方式通用词",
  );
  assert.ok(
    winningPreview.includes('const objectionTarget = isLegalTender ? "向招标人提出" : isNonTender ? "向采购人提出" : "向招标人（采购人）提出";'),
    "异议句的发起方三分支：招标招标人／非招标采购人／未带方式通用词",
  );
  assert.ok(
    winningPreview.includes("{objectionParty}对公示内容有异议的，{objectionPeriod}通过本平台或书面形式{objectionTarget}。受理单位：{company}") &&
      // 异议期限（2026-12-16 裁定）：非招标「知道公示内容之日起 2 日内且在公示期内」，招标维持「公示期内」
      winningPreview.includes('const objectionPeriod = isNonTender ? "应当在知道公示内容之日起 2 日内且在公示期内" : "应当在公示期内";'),
    "异议句经两变量出词",
  );
  assert.ok(
    !winningPreview.includes("<p>投标人（供应商）或者其他利害关系人对公示内容有异议的"),
    "写死的通用词整句不得残留",
  );
});

test("中标公告预览按方式切换：招标「最高投标限价」，非招标「开启时间／开启地点／供应商名称／响应报价」，直接采购「商谈时间／商谈地点」", () => {
  assert.ok(winningPreview.includes('const limitLabel = isLegalTender ? "最高投标限价" : "最高限价";'), "限价按招标口径取词");
  assert.ok(winningPreview.includes("三、{limitLabel}："), "第三节「最高限价／最高投标限价」");
  assert.ok(!winningPreview.includes("采购限价"), "旧「采购限价」不得残留");
  // 时间／地点行三分支（2026-12-16 直接采购与谈判采购区隔，基线第 8 节）：商谈 → 开启 → 开标
  assert.ok(winningPreview.includes('const isSingleSource = tenderType === "SINGLE_SOURCE";'), "直接采购判定");
  assert.ok(winningPreview.includes('const openTimeLabel = isSingleSource ? "商谈时间" : isNonTender ? "开启时间" : "开标时间";'), "时间行按方式取词");
  assert.ok(winningPreview.includes('const openPlaceLabel = isSingleSource ? "商谈地点" : isNonTender ? "开启地点" : "开标地点";'), "地点行按方式取词");
  assert.ok(winningPreview.includes("四、{openTimeLabel}："), "第四节经 openTimeLabel 出词");
  assert.ok(winningPreview.includes("{openPlaceLabel}："), "地点行经 openPlaceLabel 出词");
  assert.ok(!winningPreview.includes('{isNonTender ? "开启时间" : "开标时间"}'), "旧二分支持法不得残留");
  // 第五节的表头与引导句：直接采购仍随非招标分支（「供应商名称」「响应报价（元）」），不另出词
  assert.ok(winningPreview.includes('isNonTender ? "响应报价（元）" : "投标报价（元）"'), "报价列表头按方式取词");
  assert.ok(!winningPreview.includes("投标人报价（元）"), "旧表头「投标人报价（元）」不得残留");
  assert.ok(winningPreview.includes('"已按法定招标程序完成开标、评标、定标"'), "招标：法定招标程序");
  assert.ok(winningPreview.includes('"已按采购文件规定完成评审及定标"'), "非招标：采购文件规定完成评审");
  assert.ok(!winningPreview.includes("按规定招标流程进行了开标、评标、定标"), "旧引导句不得残留");
  // 主入口把采购方式传给单模板公告的预览（切换的前提；采购公告预览原本就带；2026-12-16 变更/补遗预览也收）
  assert.equal(previewEntry.split("tenderType={tenderType}").length - 1, 4, "流标/中标/采购公告/变更补遗四处预览均收到 tenderType");
});

test("流标公告预览：标题流标公告、第四节「项目终止（重新采购）原因」、第五节公示期，非招标开启、直接采购商谈", () => {
  assert.ok(failedPreview.includes("}流标公告"), "标题「流标公告」");
  assert.ok(!failedPreview.includes("流标公示"), "旧标题「流标公示」不得残留");
  assert.ok(failedPreview.includes("四、项目终止（重新采购）原因"), "第四节用法定表述");
  assert.ok(!failedPreview.includes("四、流标原因"), "旧「流标原因」节名不得残留");
  assert.ok(failedPreview.includes("五、公示期："), "第五节「公示期」");
  assert.ok(!failedPreview.includes("公示期限"), "旧「公示期限」不得残留");
  assert.ok(failedPreview.includes('const isSingleSource = tenderType === "SINGLE_SOURCE";'), "直接采购判定");
  assert.ok(failedPreview.includes('const openTimeLabel = isSingleSource ? "商谈时间" : isNonTender ? "开启时间" : "开标时间";'), "时间行按方式取词");
  assert.ok(failedPreview.includes('const openPlaceLabel = isSingleSource ? "商谈地点" : isNonTender ? "开启地点" : "开标地点";'), "地点行按方式取词");
  assert.ok(failedPreview.includes("三、{openTimeLabel}："), "第三节经 openTimeLabel 出词");
  assert.ok(failedPreview.includes("{openPlaceLabel}："), "地点行经 openPlaceLabel 出词");
  assert.ok(!failedPreview.includes('{isNonTender ? "开启时间" : "开标时间"}'), "旧二分支持法不得残留");
});

test("变更/补遗公告预览：标题保留栏目名，正文节名用「澄清或修改」与「公示期」，第四节按方式取词", () => {
  assert.ok(changeAddendumPreview.includes('change_notice: { docTitle: "变更公告"'), "变更公告栏目名保留");
  assert.ok(changeAddendumPreview.includes('addendum: { docTitle: "补遗公告"'), "补遗公告栏目名保留");
  for (const label of ["澄清或修改轮次", "澄清或修改事由", "澄清或修改内容"]) {
    assert.equal(changeAddendumPreview.split(`Label: "${label}"`).length - 1, 2, `两类节标签均为「${label}」`);
  }
  for (const old of ['"变更轮次"', '"补遗轮次"', '"变更理由"', '"补遗事由"', '"变更内容"', '"补遗内容"']) {
    assert.ok(!changeAddendumPreview.includes(old), `旧节标签 ${old} 不得残留`);
  }
  assert.ok(changeAddendumPreview.includes("七、公示期："), "第七节「公示期」");
  assert.ok(!changeAddendumPreview.includes("公示期限"), "旧「公示期限」不得残留");
  // 第四节时间行（2026-12-16 终审，基线第 8 节；与导出端 buildChangeNotice/AddendumAnnouncementPlan 同口径）：
  // 谈判/询比/竞价「开启时间」、直接采购「商谈时间」、招标两份与未带方式「开标时间」
  assert.ok(changeAddendumPreview.includes('const isSingleSource = tenderType === "SINGLE_SOURCE";'), "直接采购判定");
  assert.ok(changeAddendumPreview.includes('const openTimeLabel = isSingleSource ? "商谈时间" : isNonTender ? "开启时间" : "开标时间";'), "时间行按方式取词");
  assert.ok(changeAddendumPreview.includes("四、{openTimeLabel}："), "第四节经 openTimeLabel 出词");
  assert.ok(changeAddendumPreview.includes('openTimeLabel === "开标时间" ? "{{开标时间}}" : `{{${openTimeLabel}}}`'), "占位符随节名");
  assert.ok(!changeAddendumPreview.includes("<p>四、开标时间："), "写死的「四、开标时间：」不得残留");
});

test("采购公告预览：现公告如下、供应商资格条件及采购文件获取、公示期、非招标采购系词、招标最高投标限价", () => {
  assert.equal(invitedPreview.split("现公告如下：").length - 1, 3, "公开招标/询比竞价/谈判三个分支的引导句均为「现公告如下」");
  assert.ok(!invitedPreview.includes("现公示如下"), "旧「现公示如下」不得残留");
  assert.ok(invitedPreview.includes('"谈判采购"'), "谈判方式名与模板一致");
  assert.ok(!invitedPreview.includes("竞争性谈判"), "政采名「竞争性谈判」不得残留");
  assert.ok(invitedPreview.includes("三、供应商资格条件及采购文件获取"), "第三节栏目名");
  assert.ok(!invitedPreview.includes("报名方式及条件"), "旧「报名方式及条件」不得残留");
  assert.ok(invitedPreview.includes('isPublic ? "五、公示期" : "四、公示期"'), "公示期节名");
  assert.ok(!invitedPreview.includes("公示期限"), "旧「公示期限」不得残留");
  assert.ok(invitedPreview.includes('2、{isLegalTender ? "最高投标限价" : "最高限价"}：'), "限价按招标口径取词");
  assert.ok(invitedPreview.includes('"五、开启时间及地点"'), "非招标第五节「开启时间及地点」");
  assert.ok(invitedPreview.includes('isLegalTender ? "开标时间" : "开启时间"'), "时间行按方式取词（填的是开标时间，不写「提交响应文件截止时间」）");
  assert.ok(invitedPreview.includes('"{{开启时间}}"') && invitedPreview.includes('"开启地点"'), "占位符随节名");
  assert.ok(!invitedPreview.includes("提交响应文件截止时间"), "「提交响应文件截止时间」不得出现在时间行（与平台截止＝开标前 10 分钟字面不符）");
});

test("中标通知书预览与台账表头：顺通语病、「最高限价」「中标金额（元）」", () => {
  assert.ok(letterDialog.includes("项目评标工作已结束，现确定贵单位为中标人。"), "通知书正文与模板同句");
  assert.ok(!letterDialog.includes("现通知贵单位中标"), "旧病句不得残留");
  assert.ok(letterDialog.includes('"需求部门", "最高限价", "中标金额（元）"'), "台账预览表头");
  assert.ok(letterDialog.includes('label: "最高限价（元）"'), "台账字段名");
  assert.ok(!letterDialog.includes("控制价"), "「控制价」不得残留");
  assert.ok(ledgerDialog.includes('label: "最高限价"'), "台账预览弹窗表头「最高限价」");
  assert.ok(ledgerDialog.includes('label: "中标金额（元）"'), "台账预览弹窗表头「中标金额（元）」");
  assert.ok(!ledgerDialog.includes("控制价") && !ledgerDialog.includes("中标价（元）"), "旧表头不得残留");
});

test("直接采购备案表：成交金额、成交供应商确认单、成交通知书", () => {
  for (const word of ["成交金额", "成交供应商确认单", "成交通知书"]) {
    assert.ok(filingDialog.includes(word), `含「${word}」`);
  }
  assert.ok(!filingDialog.includes("中标金额"), "「中标金额」不得残留");
  assert.ok(!filingDialog.includes("中选供应商确认单") && !filingDialog.includes("中选通知书"), "「中选」旧词不得残留");
});

test("公告表单：栏目名「供应商资格条件及采购文件获取」，骨架与提示词去「报名」、「确认拟参与」", () => {
  assert.ok(templates.includes('label: "供应商资格条件及采购文件获取"'), "字段名");
  assert.ok(!templates.includes('label: "报名方式及条件"'), "旧字段名不得残留");
  for (const src of [templates, dialog]) {
    assert.ok(src.includes("确认拟参与"), "骨架句「确认拟参与」");
    assert.ok(!src.includes("确认投标意向"), "旧「确认投标意向」不得残留");
    assert.ok(!src.includes("报名方式："), "骨架首行不再写「报名方式」");
  }
  assert.ok(templates.includes("参与方式：访问https://ssyc.scsfjt.com"), "提示词骨架首行「参与方式」");
  assert.ok(dialog.includes("参与方式：访问https://ssyc.scsfjt.com"), "保底骨架首行「参与方式」");
  assert.ok(dialog.includes('<option value="price">投标报价（元）</option>'), "公示列选项与模板表头同口径");
});

test("公告预览的模板说明注释按现状写：不再提「采用竞争性谈判方式」「内部竞标（竞价）公告」", () => {
  // 2026-11-12 那段注释写的是改词前的模板标题与引导句，2026-12-16 随十份公告模板改词重写
  assert.ok(!previewRaw.includes("采用竞争性谈判方式"), "注释里的旧引导句不得残留");
  assert.ok(!previewRaw.includes("内部竞标（竞价）公告"), "注释里的旧模板标题不得残留");
  assert.ok(previewRaw.includes("文案对齐导出模板"), "说明注释仍在");
  for (const word of ["谈判采购公告", "询比采购公告", "竞价采购公告", "现公告如下", "采用谈判采购方式"]) {
    assert.ok(previewRaw.includes(word), `注释按现状点名「${word}」`);
  }
});
