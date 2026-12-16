import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { stripComments } from "../../lib/__tests__/helpers/strip-comments";

const raw = readFileSync(resolve("src/components/tender-write/tender-preview-document.tsx"), "utf8");
const source = stripComments(raw);

test("preview filled values are styled blue instead of red", () => {
  assert.doesNotMatch(source, /text-red-600/);
  assert.match(source, /text-blue-600/);
});

/**
 * 采购文件预览镜像六份已入库模板（apps/api/模板文件，2026-12-14 按对照表改词 + 2026-12-16 最终版
 * 0dfad316d，docs/术语巡查-2026-12/文书落地-采购文件.md）：这里守「所见与所导相符」——模板侧由 api 的
 * tender-write spec 读真实模板守。读源码守卫：镜像面的词被改回旧说法即红。
 * 模板最终版：非招标三份时间行「开启时间：」（地点行仍是「地　　点：」）、直接采购时间行「商谈时间：」
 * （地点行「递交和商谈地点：」）、招标两份不变、邀请招标第五节「五、邀请方式」。
 */

/** 取 [起标记, 止标记) 之间的源码段（去注释后）——断言落在具体组件内 */
function block(startMarker: string, endMarker: string): string {
  const s = source.indexOf(startMarker);
  assert.ok(s >= 0, `缺少起始标记 ${startMarker}`);
  const e = source.indexOf(endMarker, s + startMarker.length);
  assert.ok(e > s, `缺少结束标记 ${endMarker}`);
  return source.slice(s, e);
}

const negotiation = block("function CompetitiveNegotiationPreview", "function SingleSourcePreview");
const singleSource = block("function SingleSourcePreview", "function InquiryPurchasePreview");
const inquiry = block("function InquiryPurchasePreview", "function InternalBiddingPreview");
/** InternalBiddingPreview 是文件最后一个函数——切到文件尾 */
const internal = source.slice(source.indexOf("function InternalBiddingPreview"));
assert.ok(internal.length > 0 && internal.startsWith("function InternalBiddingPreview"), "缺少 InternalBiddingPreview");

test("谈判采购预览：第四节「提交及开启响应文件」，时间行「开启时间」、地点行仍「地　　点」；「谈判小组」「综合评分法评审标准」为模板现行词", () => {
  assert.ok(negotiation.includes("四、提交及开启响应文件"), "第四节标题（TP-08）");
  assert.ok(!negotiation.includes("四、响应文件提交、开标"), "旧第四节标题不得残留");
  assert.ok(negotiation.includes("开启时间：<PreviewValue"), "时间行随模板最终版");
  assert.ok(negotiation.includes("地　　点：<PreviewValue value={draft.bidOpeningPlace}"), "地点行模板仍是「地　　点：」");
  assert.ok(!negotiation.includes("开标时间：<PreviewValue"), "谈判预览不得再写「开标时间：」");
  assert.ok(!negotiation.includes("开启地点"), "模板没有「开启地点」这个标签，预览不得凭空写");
  assert.ok(negotiation.includes("综合评分法评审标准"), "评分标准名已是模板现行词");
  assert.ok(!negotiation.includes("综合评分法评标标准"), "招标口径的「评标标准」不得混入谈判预览");
  assert.ok(negotiation.includes("谈判小组"), "谈判小组是谈判模板现行词（TP-03 保留）");
  assert.ok(!negotiation.includes("谈判文件"), "旧「谈判文件」不得残留");
  assert.ok(negotiation.includes("谈判采购文件实质性响应"), "5.1 段「谈判采购文件」（TP-04）");
  // 前附表 15：条目格与内容格都要是成交口径——条目格钉单元格本身，不被同一行内容格的
  // 「确定成交供应商」满足（2026-12-16 评审：此前 includes 被内容格满足而空转，条目格漏改未被发现）
  assert.ok(negotiation.includes(">15</td>"), "前附表 15 条款号");
  assert.ok(negotiation.includes(">确定成交供应商</td>"), "前附表 15 条目格");
  assert.ok(negotiation.includes("最低价成交"), "前附表 15 内容");
  assert.ok(!negotiation.includes("确定中标人"), "谈判预览不得出现招标口径的「确定中标人」");
  assert.ok(!negotiation.includes("最低价中标"), "招标口径的「中标」不得残留");
});

test("直接采购预览：邀请书、第二节「递交及商谈」、时间／地点行与前附表两格均为商谈口径（模板最终版）", () => {
  assert.ok(singleSource.includes('title="直接采购邀请书"'), "第一部分标题（ZJ-06）");
  assert.ok(!singleSource.includes("直接采购邀请函"), "旧「邀请函」不得残留");
  assert.ok(singleSource.includes("二、响应文件递交及商谈的时间及地点"), "第二节标题（ZJ-11）");
  assert.ok(!singleSource.includes("二、响应文件递交、开标的时间及地点"), "旧第二节标题不得残留");
  assert.ok(singleSource.includes("1．商谈时间：<PreviewValue"), "时间行（模板最终版 0dfad316d）");
  assert.ok(singleSource.includes("2．递交和商谈地点： <PreviewValue"), "地点行（ZJ-13，模板冒号后带一个空格）");
  assert.ok(singleSource.includes("必须在递交截止时间前送达商谈地点"), "地点行后半句（ZJ-13）");
  assert.ok(!singleSource.includes("必须在开标时间前送达谈判地点"), "旧句不得残留");
  assert.ok(!singleSource.includes("递交截止及商谈时间"), "12-14 的过渡标签在最终版已改「商谈时间」，预览不得残留");
  assert.equal(singleSource.split(">商谈时间</td>").length - 1, 1, "前附表第 6 格（最终版「商谈时间」）");
  assert.ok(singleSource.includes(">商谈地点</td>"), "前附表第 7 格（ZJ-14）");
  assert.ok(!singleSource.includes(">谈判地点</td>"), "前附表旧「谈判地点」不得残留");
  assert.ok(!singleSource.includes(">开标时间</td>"), "前附表旧「开标时间」不得残留");
  // 占位符名不动（模板 {{开标时间}}／{{开标地点}} 未变）
  assert.ok(singleSource.includes('placeholder="{{开标时间}}"') && singleSource.includes('placeholder="{{开标地点}}"'), "占位符名不动");
});

test("询比预览：第四节「提交及开启响应文件」、时间行「开启时间」地点行「地　　点」、16.1「确定成交供应商」与「评审小组」", () => {
  assert.ok(inquiry.includes("section4: '四、提交及开启响应文件'"), "第四节标题（XB-23）");
  assert.ok(!inquiry.includes("提交、开标"), "旧第四节标题不得残留");
  assert.ok(inquiry.includes("openTime: '开启时间'"), "时间行随模板最终版");
  assert.ok(inquiry.includes("{T.openTime}：<PreviewValue"), "时间行经 T 取词");
  assert.ok(inquiry.includes("地　　点：<PreviewValue value={draft.bidOpeningPlace}"), "地点行模板仍是「地　　点：」");
  assert.ok(!inquiry.includes("开启地点"), "模板没有「开启地点」这个标签，预览不得凭空写");
  assert.ok(inquiry.includes(">确定成交供应商</td>"), "16.1 条目（XB-02）");
  assert.ok(!inquiry.includes(">确定成交人</td>"), "旧「确定成交人」不得残留");
  assert.ok(inquiry.includes("由评审小组推荐成交候选人"), "16.1 内容（XB-22）");
  assert.ok(!inquiry.includes("询比小组"), "旧「询比小组」不得残留");
  assert.ok(inquiry.includes("六、综合评分法评审标准"), "评分标准名");
  assert.ok(inquiry.includes("8.1本项目采用的评审办法为："), "评审办法引导句（评审口径，模板「8.1」后无空格）");
});

test("竞价／邀请招标／公开招标预览按方式切换：章节名、限价、第四节、时间行、第三章口径、16.1", () => {
  // 邀请招标（YQ-35／YQ-37）
  assert.ok(internal.includes("chapter: '投标邀请书'"), "邀请招标第一章名（YQ-35）");
  assert.ok(!internal.includes("chapter: '招标邀请'"), "旧「招标邀请」不得残留");
  assert.equal(internal.split("priceLabel: '最高投标限价'").length - 1, 2, "招标两份限价「最高投标限价」（YQ-37／GK-32）");
  assert.equal(internal.split("priceLabel: '最高限价'").length - 1, 1, "竞价限价仍「最高限价」");
  assert.ok(internal.includes("{T.priceLabel}：<PreviewValue value={draft.maxPrice}"), "前附表报价行经 T 取词");
  assert.ok(internal.includes("超过{T.priceLabel}的报价为无效报价"), "前附表报价行第二句经 T 取词");
  assert.ok(internal.includes("3.项目最高限价（含税）：{T.priceLabel}<PreviewValue"), "一、3 限价句经 T 取词");
  assert.ok(internal.includes("在招标文件获取期间下载招标文件"), "邀请招标文件获取方式（YQ-02）");
  assert.ok(internal.includes("以投标邀请书方式定向邀请特定投标人参加投标，不对外公开发布招标公告"), "邀请招标第五节正文（YQ-36）");
  assert.ok(internal.includes("mediaTitle: '五、邀请方式'"), "邀请招标第五节标题（模板最终版）");
  assert.equal(internal.split("mediaTitle: '五、发布公告的媒介'").length - 1, 2, "公开招标与竞价第五节标题不变");
  // 第四节与时间行（JJ-35；招标两份不变；地点行模板三份都仍是「地　　点：」）
  assert.ok(internal.includes("section4: '四、提交及开启响应文件'"), "竞价第四节（JJ-35）");
  assert.equal(internal.split("section4: '四、投标文件提交、开标'").length - 1, 2, "招标两份第四节不变");
  assert.equal(internal.split("openTime: '开标时间'").length - 1, 2, "招标两份仍是「开标时间」");
  assert.equal(internal.split("openTime: '开启时间'").length - 1, 1, "竞价「开启时间」");
  assert.ok(internal.includes("{T.openTime}：<PreviewValue"), "时间行经 T 取词");
  assert.ok(internal.includes("地　　点：<PreviewValue value={draft.bidOpeningPlace}"), "地点行模板仍是「地　　点：」");
  assert.ok(!internal.includes("开启地点"), "模板没有「开启地点」这个标签，预览不得凭空写");
  // 第三章口径（JJ-05／JJ-02／JJ-34）：竞价评审，招标评标
  assert.equal(internal.split("chapter3: '评标程序和评标标准'").length - 1, 2, "招标两份第三章「评标程序和评标标准」（YQ-04／GK-02）");
  assert.ok(!internal.includes("评标程序和评定成交的标准"), "招标两份旧第三章名不得残留");
  assert.ok(internal.includes("chapter3: '评审程序和评定成交的标准'"), "竞价第三章「评审程序和评定成交的标准」（JJ-05）");
  assert.ok(internal.includes("'8.1本项目采用的评审办法为：'") && internal.includes("'8.1 本项目采用的评标办法为：'"), "引导句按方式取词（JJ-02；竞价「8.1」后无空格、招标两份带空格，各随模板）");
  assert.ok(!internal.includes("本项目采用的评标方法"), "旧「评标方法」引导句不得残留");
  assert.ok(internal.includes("经评审的最低价法"), "竞价「经评审的最低价法」（JJ-34）");
  assert.ok(internal.includes("☐最低评标价法"), "招标两份「最低评标价法」按裁定保留");
  // 16.1：竞价成交口径（JJ-14／JJ-15），招标中标口径
  // 一、2 项目概况行（2026-12-16 终审）：招标两份模板 #58「项目概况和招标内容」、竞价「项目概况和采购内容」
  assert.equal(internal.split("overviewLabel: '招标内容'").length - 1, 2, "招标两份「招标内容」");
  assert.equal(internal.split("overviewLabel: '采购内容'").length - 1, 1, "竞价「采购内容」");
  assert.ok(internal.includes("2.项目概况和{T.overviewLabel}："), "一、2 经 T 取词");
  assert.ok(!internal.includes("<p>2.项目概况和采购内容："), "写死的「2.项目概况和采购内容：」不得残留");
  assert.ok(internal.includes('placeholder="{{项目概况和采购内容}}"'), "占位符名不动");
  // 16.1 条目按方式取词
  assert.ok(internal.includes("? '确定成交供应商' : '确定中标人'"), "16.1 条目按方式取词");
  assert.ok(internal.includes("则业绩数量丰富者成交；若业绩数量亦相同的，则由价格和业绩相同的供应商启动二次报价"), "竞价 16.1 内容");
  assert.ok(internal.includes("则业绩数量多者中标，若业绩数量亦相同的，则由价格和业绩相同投标人启动二次报价"), "招标 16.1 内容（模板现行句）");
  assert.ok(!internal.includes("由评标委员会推荐中标候选人"), "旧「由评标委员会推荐中标候选人」不是模板现行句");
});

test("预览里而模板里没有的界面引导语不动（评分标准待填写提示）", () => {
  assert.equal(source.split("评分标准待填写").length - 1, 3, "谈判／询比／招标三处界面提示保留");
});
