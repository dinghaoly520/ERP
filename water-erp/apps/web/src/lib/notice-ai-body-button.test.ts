import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 公告正文 AI 双按钮 + 发布预览确认（2026-12-09 用户裁定，公告正文 AI+发布预览确认 spec §B/§C）：
 * ① 两公告页正文区挂「AI 生成/优化」（按正文空否自动选 mode）与「自动调整格式」（固定
 *    format）双按钮——模式判定走接口而非本地规则，结果过公文归一幂等回填；
 * ② 发布拆两段：发布按钮只做校验段（不通过原地 toast 不弹窗），通过后弹发布预览弹窗，
 *    「确认发布」才执行落库段（saveNew/save 'PUBLISHED' 原路径，行为零变化）；
 * ③ 接口路径必须在 /ai/ 前缀下——web 门户 proxy 慢档白名单按前缀 /api/ai/ 放行（LLM 调用
 *    最长 90s），挪到别的前缀会被默认档掐断成超时。页面带路由跑不了行为测试，用「读源码」守接线。
 */

function src(rel: string): string {
  return stripComments(readFileSync(new URL(rel, import.meta.url), "utf8"));
}

const newPage = src("../app/(main)/notice/new/page.tsx");
const editPage = src("../app/(main)/notice/[id]/page.tsx");
const apiLib = src("./api/announcement.ts");
const modalSrc = src("../components/notice/notice-publish-preview-modal.tsx");

for (const [name, page] of [["新建页", newPage], ["编辑页", editPage]] as const) {
  test(`${name}：正文双按钮——AI 按钮按正文空否自动选模式，格式按钮固定 format`, () => {
    assert.ok(page.includes("aiGenerateAnnouncementBody"), `${name}应引入并调用 lib 封装`);
    // 模式自动：空=generate、非空=optimize（判定走服务端约定：optimize/format 须有文字）
    assert.ok(
      page.includes("mode: which === 'format' ? 'format' : hasText ? 'optimize' : 'generate'"),
      `${name}AI 按钮模式应按正文空否自动选择`,
    );
    // 判空按剥离标签后的文字（富文本空壳不算有内容）
    assert.ok(
      page.includes("content.replace(/<[^>]+>/g, '').replace(/&nbsp;/gi, '').trim()"),
      `${name}正文空否应按剥标签后的文字判定`,
    );
    // 格式按钮对空正文先拦（服务端 format 须有文字）
    assert.ok(page.includes("'正文为空，请先生成或填写内容'"), `${name}格式按钮应拦空正文`);
    // 三态文案 + 单飞：两按钮共享 aiBodyBusy，忙期间全禁
    assert.ok(page.includes("'AI 生成中…'"), `${name}AI 按钮忙态文案`);
    assert.ok(page.includes("'调整中…'"), `${name}格式按钮忙态文案`);
    assert.ok(page.includes("'自动调整格式'"), `${name}格式按钮文案`);
    assert.ok(
      (page.match(/disabled=\{aiBodyBusy !== null\}/g) || []).length >= 2,
      `${name}两按钮忙期间应同时禁用（单飞）`,
    );
    // 结果过公文归一后回填编辑器（与各读端归一幂等同款）
    assert.ok(
      page.includes("setContent(normalizeAnnouncementContentHtml(r.content, title))"),
      `${name}结果应过公文归一后回填`,
    );
    // 空结果两态提示
    assert.ok(page.includes("'未产生格式调整，正文已是规范结构'"), `${name}格式无变化提示`);
    assert.ok(page.includes("'AI 未返回内容，请稍后重试'"), `${name}AI 空结果提示`);
    // 失败两态走 userFacingMessage 兜底
    assert.ok(page.includes("'格式调整失败，请稍后重试'"), `${name}格式失败兜底`);
    assert.ok(page.includes("'AI 生成失败，请稍后重试'"), `${name}AI 失败兜底`);
    // 上下文：TYPE_META 全字段进 siblings（正文自身不在字段表）
    assert.ok(
      page.includes("TYPE_META[type].map(x => [x.label, metadata[x.key] || ''])"),
      `${name}siblings 应为 TYPE_META 全字段`,
    );
  });

  test(`${name}：发布拆两段——按钮只校验并弹预览，确认才落库`, () => {
    // 发布按钮绑定校验段
    assert.ok(page.includes("onClick={startPublish}"), `${name}发布按钮应绑定 startPublish`);
    // 按钮文案：新建页按定时/即时切换（2026-12-09 起不变）；编辑页 2026-12-22 用户裁定删除
    // 「设定时发布」选项后恒为「发布」——那一版只改了页面、没同步这份用例
    assert.ok(
      name === "编辑页"
        ? page.includes('{busy ? "处理中…" : "发布"}')
        : page.includes("scheduleMode === 'scheduled' ? '设定时发布' : '发布'") ||
          page.includes('scheduleMode === \'scheduled\' ? "设定时发布" : "发布"'),
      name === "编辑页"
        ? "编辑页发布按钮应恒为「发布」——2026-12-22 用户裁定删除「设定时发布」选项"
        : "新建页发布按钮文案应维持不变",
    );
    // 校验段不通过原地 toast 返回、通过则弹预览（无 saveNew/save 夹在中间）
    assert.ok(page.includes("setPreviewOpen(true);"), `${name}校验通过应弹发布预览`);
    // 确认段走原落库路径
    const confirmSeg = page.slice(page.indexOf("const confirmPublish"));
    const confirmEnd = confirmSeg.indexOf("};");
    const confirmBody = confirmSeg.slice(0, confirmEnd);
    assert.ok(
      confirmBody.includes("saveNew('PUBLISHED')") || confirmBody.includes("save('PUBLISHED')"),
      `${name}确认发布应执行原落库段`,
    );
    // 预览 meta 与保存共用同一份组装（预览=所见即落库）
    assert.ok(
      page.includes("meta={configToMetadata(publishConfig, buildFormMeta())}") ||
        page.includes("meta={configToMetadata(publishConfig, buildSaveMeta())}"),
      `${name}预览 meta 应与保存同源组装`,
    );
    assert.ok(page.includes("<NoticePublishPreviewModal"), `${name}应渲染发布预览弹窗`);
  });
}

test("lib 封装：路径在 /ai/ 前缀下（proxy 慢档白名单按前缀放行，勿挪）", () => {
  assert.ok(
    apiLib.includes("api.post('/ai/announcement-body-generate', payload)"),
    "aiGenerateAnnouncementBody 应 POST /ai/announcement-body-generate",
  );
});

test("发布预览弹窗：内嵌共享预览件（高度约束）+「返回修改/确认发布」双钮 + busy 锁", () => {
  assert.ok(modalSrc.includes("PortalAnnouncementPreview"), "应内嵌共享门户预览件");
  // 共享件根类名自带 flex-1 overflow-y-auto——弹窗内嵌须给固定高度约束
  assert.ok(modalSrc.includes("h-[62vh]"), "外壳应给预览件固定高度约束");
  assert.ok(modalSrc.includes("返回修改") && modalSrc.includes("确认发布"), "底部双钮文案");
  assert.ok(modalSrc.includes("确认定时发布"), "定时模式确认钮文案");
  assert.ok(modalSrc.includes("neu-btn-group"), "底部按钮组应走 neu-btn-group 等宽样式");
  // busy 锁：落库中确认钮转「处理中…」且弹窗外关闭（X/遮罩/ESC）一并锁住
  assert.ok(modalSrc.includes("{busy ? '处理中…' :"), "确认钮忙态文案");
  assert.ok(modalSrc.includes("if (!busy) onClose();"), "落库中不应可关闭弹窗");
  // 定时模式发布时间标签明示「定时发布」
  assert.ok(modalSrc.includes("定时发布"), "定时模式发布时间应明示");
});

test("正文双按钮贴最右（2026-12-10 用户裁定）：新建页 legend 拉满行宽（w-full——legend 默认收缩 ml-auto 推不动），编辑页容器 justify-between", () => {
  assert.ok(
    newPage.includes('legend className="flex w-full items-center'),
    "新建页正文 legend 应 w-full 拉满行宽，ml-auto 按钮组才真正贴右",
  );
  assert.ok(newPage.includes("ml-auto"), "新建页按钮组应 ml-auto 贴右");
  const editBodyHeader = editPage.split("\n").find((l) => l.includes("正文内容"));
  assert.ok(editBodyHeader !== undefined, "编辑页应存在正文内容区块头");
  const editFlex = editPage.includes("mb-1.5 flex items-center justify-between gap-2");
  assert.ok(editFlex, "编辑页正文头应 justify-between（label 左、按钮组右）");
});

test("编辑器公文排版 WYSIWYG（2026-12-10 用户裁定「标题加粗居中/段落缩进/大点加粗」）：两页 contentClassName + 规则注入两件配套（单一源共享常量）", () => {
  for (const [name, page] of [["新建页", newPage], ["编辑页", editPage]] as const) {
    assert.ok(
      page.includes("NOTICE_DOC_CONTENT_CSS"),
      `${name}应引入公文排版 CSS 常量（缺了则 AI 输出类名齐全但渲染无样式——新建页 2026-12-10 实录）`,
    );
    assert.ok(
      page.includes("<style>{NOTICE_DOC_CONTENT_CSS}</style>"),
      `${name}应注入公文排版规则`,
    );
    assert.ok(
      page.includes('contentClassName="notice-doc-content"'),
      `${name}编辑器应挂 notice-doc-content`,
    );
  }
});

test("正文 AI 载荷带落款要素（2026-12-10 用户裁定「若有发布单位，右下角需要落款和日期」）：两页传 publisherName+publishDate，新建页平台级不落款", () => {
  assert.ok(
    newPage.includes("publisherName: publisherChoice === '__platform__'"),
    "新建页：发布单位=admin 选定/登录人公司名，平台级（__platform__）不落款",
  );
  assert.ok(newPage.includes("publishDate,"), "新建页应传发布日期");
  assert.ok(
    editPage.includes("publisherName: ann.companyName || ''"),
    "编辑页：发布单位=公告归属快照（编辑不改归属）",
  );
  assert.ok(editPage.includes("publishDate,"), "编辑页应传发布日期");
});
