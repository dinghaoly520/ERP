import test from "node:test";
import assert from "node:assert/strict";

// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行
import { normalizeAnnouncementContentHtml } from "./announcement-prose.ts";

test("公文排版：粘连标题拆分居中 + 「一、」节标题加粗标记 + 正文段落保留", () => {
  const html = "<p><strong>电梯维保服务项目</strong><strong>询比采购公告</strong>四川水发兴川置业管理有限公司拟采用询比方式采购，现公示如下：</p>"
    + "<p>一、项目信息</p>"
    + "<p>采 购 人：四川水发兴川置业管理有限公司</p>";
  const out = normalizeAnnouncementContentHtml(html, "电梯维保服务项目询比采购公告");
  assert.ok(out.includes('<p class="ann-prose-title">电梯维保服务项目询比采购公告</p>'), out);
  assert.ok(out.includes("<p>四川水发兴川置业管理有限公司拟采用询比方式采购，现公示如下：</p>"), out);
  assert.ok(out.includes('<p class="ann-prose-h">一、项目信息</p>'), out);
  assert.ok(out.includes("<p>采 购 人：四川水发兴川置业管理有限公司</p>"), out);
});

test("既有归一不回归：监督块粘连断行 + 空白段剔除照常生效", () => {
  const html = "<p>监督部门：兴川置业党支部联系人：邓云玲</p><p>　</p><p>正文</p>";
  const out = normalizeAnnouncementContentHtml(html);
  assert.ok(out.includes("监督部门：兴川置业党支部<br/>联系人：邓云玲"), out);
  assert.ok(!out.includes("　</p>"), out);
});

test("库内标题与正文粘连前缀不一致（列表标题带前缀）→ 形态启发式按首个「公告」边界拆分", () => {
  const html = "<p><strong>便携式全液压岩心钻机（800型）采购</strong><strong>谈判采购公告</strong>四川水发勘测设计研究有限公司采用竞争性谈判方式采购，现公示如下：</p>"
    + "<p>一、项目信息</p>";
  // 列表标题带「谈判文件公告 — 」前缀，与正文粘连串不相等 → 走启发式
  const out = normalizeAnnouncementContentHtml(html, "谈判文件公告 — 便携式全液压岩心钻机（800型）采购");
  assert.ok(out.includes('<p class="ann-prose-title">便携式全液压岩心钻机（800型）采购谈判采购公告</p>'), out);
  assert.ok(out.includes("<p>四川水发勘测设计研究有限公司采用竞争性谈判方式采购，现公示如下：</p>"), out);
  assert.ok(out.includes('<p class="ann-prose-h">一、项目信息</p>'), out);
});

test("启发式形态校验防误拆：候选过短/含标点/正文段先于标题 → 不拆", () => {
  // 候选标题（至首个「公告」）不足 8 字 → 不拆
  const short = normalizeAnnouncementContentHtml("<p>发公告了各位注意查收</p>", "别的标题");
  assert.ok(!short.includes("ann-prose-title"), short);
  // 候选内含逗号（正文形态）→ 不拆
  const comma = normalizeAnnouncementContentHtml("<p>按公告要求，请及时报名参加</p>", "别的标题");
  assert.ok(!comma.includes("ann-prose-title"), comma);
});

test("段内 br 编号项拆独立段落（首行缩进前提）；非编号续行保持 br", () => {
  const html = "<p>3、工期及进度要求：<br/>1）合同签订之日起供货。<br/>2）到货后安装。<br/>尾部说明无编号</p>";
  const out = normalizeAnnouncementContentHtml(html, null);
  // 编号行拆为独立 <p>（各获首行缩进）
  assert.ok(out.includes("<p>3、工期及进度要求：</p>"), out);
  assert.ok(out.includes("<p>1）合同签订之日起供货。</p>"), out);
  assert.ok(out.includes("<p>2）到货后安装。<br/>尾部说明无编号</p>"), out);
  // 无编号续行保持 br（不拆段）
  assert.ok(out.includes("<br/>尾部说明无编号"), out);
});

test("句内粘连拆段（存量兜底）：句末短标签与句点式编号项各自成段、序号归一 1）", () => {
  const html = "<p>报名方式：访问https://ssyc.scsfjt.com供应商门户进行注册、查询项目、确认投标意向和文件投递。资格条件：1.持有有效营业执照；2.未被列入名单。</p>";
  const out = normalizeAnnouncementContentHtml(html, null);
  assert.ok(out.includes("文件投递。</p><p>资格条件：</p>"), out);
  assert.ok(out.includes("<p>1）持有有效营业执照；</p>"), out);
  assert.ok(out.includes("<p>2）未被列入名单。</p>"), out);
  assert.ok(out.includes("https://ssyc.scsfjt.com"), out);
});

test("句内拆段防误伤：小数（873000.00）与「第3、4章」不拆", () => {
  const out = normalizeAnnouncementContentHtml("<p>采购预算873000.00元，评审按第3、4章执行。</p>", null);
  assert.ok(out.includes("873000.00元"), out);
  assert.ok(out.includes("第3、4章"), out);
  assert.ok(!out.includes("</p><p>"), out);
});

test("混排形态（句内粘连首截 + br 续行）：资格条件标签与 1. 粘连项均拆段", () => {
  const html = "<p>报名方式：访问https://ssyc.scsfjt.com供应商门户进行注册、查询项目、确认投标意向和文件投递。资格条件：1.持有有效营业执照或事业单位法人证书；<br />2.未被列入严重违法失信名单；<br />3.未被信用中国列入名单。</p>";
  const out = normalizeAnnouncementContentHtml(html, null);
  assert.ok(out.includes("文件投递。</p><p>资格条件：</p>"), out);
  assert.ok(out.includes("<p>1）持有有效营业执照或事业单位法人证书；</p>"), out);
  assert.ok(out.includes("<p>2）未被列入严重违法失信名单；</p>"), out);
  assert.ok(out.includes("<p>3）未被信用中国列入名单。</p>"), out);
});

test("首段与标题非前缀关系（异构存量）→ 不猜测、原样返回；无 <p> 纯文本直通", () => {
  const html = "<p>正文与标题无关</p><p>一、项目信息</p>";
  const out = normalizeAnnouncementContentHtml(html, "某公告标题");
  assert.ok(!out.includes("ann-prose-title"), out);
  const plain = normalizeAnnouncementContentHtml("纯文本无段落", "标题");
  assert.equal(plain, "纯文本无段落");
});

test("单项列表包壳的节标题解包（docx 列表样式存量）：ol/ul 单 li 命中「N、」形态 → 普通段落接管加粗缩进", () => {
  // 生产实录（2026-11-23 竞价公告）：模板「四、五、六」行用 Word 列表样式，mammoth 产
  // <ol><li><strong>四、公示期限</strong></li></ol>——列表项非 <p>，加粗标记不命中且吃列表缩进错位
  const html = "<p>三、报名方式及条件</p><p>报名方式等。</p>"
    + "<ol><li><strong>四、公示期限</strong></li></ol>"
    + "<p>本公告有效期。</p>"
    + "<ol><li><strong>五、开标时间及地点</strong></li></ol>";
  const out = normalizeAnnouncementContentHtml(html, null);
  assert.ok(out.includes('<p class="ann-prose-h"><strong>四、公示期限</strong></p>'), out);
  assert.ok(out.includes('<p class="ann-prose-h"><strong>五、开标时间及地点</strong></p>'), out);
  assert.ok(!out.includes("<ol>"), out);
});

test("列表解包防误伤：多项真列表与非标题单 li 不动", () => {
  const multi = normalizeAnnouncementContentHtml("<ol><li>一、条件甲</li><li>二、条件乙</li></ol>", null);
  assert.ok(multi.includes("<ol>"), multi);
  const plain = normalizeAnnouncementContentHtml("<ol><li>普通列表项</li></ol>", null);
  assert.ok(plain.includes("<ol>"), plain);
});

test("公示类标题拆分（2026-11-24 流标公示实录）：首段以「X…公示」结尾粘连——启发式边界扩至公示词", () => {
  const html = "<p><strong>便携式全液压岩心钻机（800型）采购</strong><strong>流标公示</strong>一、项目名称：便携式全液压岩心钻机（800型）采购</p><p>四、流标原因</p>";
  const out = normalizeAnnouncementContentHtml(html, "流标公告 — 便携式全液压岩心钻机（800型）采购");
  assert.ok(out.includes('<p class="ann-prose-title">便携式全液压岩心钻机（800型）采购流标公示</p>'), out);
});

test("整段独立标题拆分（2026-11-25 流标公示实录）：首段只含标题、无粘连正文——整段命中「X…公告/公示」形态即拆居中", () => {
  const html = "<p><strong>便携式全液压岩心钻机（800型）采购流标公示</strong></p><p><strong>一、项目名称：便携式全液压岩心钻机（800型）采购</strong></p><p>四、流标原因</p>";
  const out = normalizeAnnouncementContentHtml(html, "流标公告 — 便携式全液压岩心钻机（800型）采购");
  assert.ok(out.includes('<p class="ann-prose-title">便携式全液压岩心钻机（800型）采购流标公示</p>'), out);
});

test("轮次后缀标题拆分（2026-11-25 变更/补遗实录）：标题带「（第N轮）」——独立段与粘连正文两形态都拆居中", () => {
  // 独立段形态（补遗公告模板 p0 = {{项目名称}}补遗公告（第{{变更轮次}}轮））
  const standalone = normalizeAnnouncementContentHtml(
    "<p><strong>便携式全液压岩心钻机（800型）采购补遗公告（第1轮）</strong></p><p>一、项目名称：便携式全液压岩心钻机（800型）采购</p>",
    "补遗公告 — 便携式全液压岩心钻机（800型）采购");
  assert.ok(standalone.includes('<p class="ann-prose-title">便携式全液压岩心钻机（800型）采购补遗公告（第1轮）</p>'), standalone);
  // 粘连形态：标题（含轮次后缀）与正文同段
  const glued = normalizeAnnouncementContentHtml(
    "<p><strong>便携式全液压岩心钻机（800型）采购变更公告（第2轮）</strong>一、项目名称：X</p>",
    "变更公告 — 便携式全液压岩心钻机（800型）采购");
  assert.ok(glued.includes('<p class="ann-prose-title">便携式全液压岩心钻机（800型）采购变更公告（第2轮）</p>'), glued);
});
test("轮次后缀防误伤：正文引用句「详见第二章采购公告（附录一）」不拆", () => {
  const out = normalizeAnnouncementContentHtml(
    "<p>评审依据详见第二章采购公告（附录一）执行。</p><p>正文</p>", "某公告标题");
  assert.ok(!out.includes("ann-prose-title"), out);
});

test("归一幂等（2026-12-09 正文 AI 格式化回填前提）：二次归一不再变形——粘连标题/br 编号/句内拆段/监督块四形态", () => {
  // 正文「自动调整格式」结果回填编辑器前过归一（两公告页 runBodyAi）；归一产物再过各读端
  // 归一（预览/详情页渲染前）——两次归一结果必须一致，否则格式化回填后展示端二次变形
  const forms: Array<[string, string | null]> = [
    ["<p><strong>电梯维保服务项目</strong><strong>询比采购公告</strong>四川水发兴川置业管理有限公司拟采用询比方式采购，现公示如下：</p><p>一、项目信息</p>", "电梯维保服务项目询比采购公告"],
    ["<p>3、工期及进度要求：<br/>1）合同签订之日起供货。<br/>2）到货后安装。</p>", null],
    ["<p>报名方式：访问https://ssyc.scsfjt.com供应商门户进行注册、查询项目、确认投标意向和文件投递。资格条件：1.持有有效营业执照；2.未被列入名单。</p>", null],
    ["<p>监督部门：兴川置业党支部联系人：邓云玲</p><p>正文</p>", null],
  ];
  for (const [html, title] of forms) {
    const once = normalizeAnnouncementContentHtml(html, title);
    const twice = normalizeAnnouncementContentHtml(once, title);
    assert.equal(twice, once, `二次归一应稳定：${once}`);
  }
});

test("稳健性 I-2 前端对位（2026-12-10 复审）：规范标题段（ann-prose-title 类）不再被拆——实体标题不误拆两段、往返幂等", () => {
  const canonical = '<p class="ann-prose-title">关于A&amp;B公司采购公告延期开标的通知</p><p>正文第一段。</p>';
  const once = normalizeAnnouncementContentHtml(canonical, "关于A&B公司采购公告延期开标的通知");
  assert.equal(once, canonical, "带类规范标题段应原样返回（不再启发式拆分）");
  const twice = normalizeAnnouncementContentHtml(once, "关于A&B公司采购公告延期开标的通知");
  assert.equal(twice, once);
});

test("稳健性 I-2：无类粘连段含实体标题 → 解码比对命中拆分，回写转义保持合法 HTML", () => {
  const html = "<p>关于A&amp;B公司系统升级的通知各位同事：本周六升级。</p><p>正文。</p>";
  const out = normalizeAnnouncementContentHtml(html, "关于A&B公司系统升级的通知");
  assert.ok(out.includes('<p class="ann-prose-title">关于A&amp;B公司系统升级的通知</p>'), out);
  assert.ok(out.includes("<p>各位同事：本周六升级。</p>"), out);
});
