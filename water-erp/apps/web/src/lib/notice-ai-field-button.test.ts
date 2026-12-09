import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 公告结构化长文本字段「AI 生成/优化」按钮（2026-12-09）：
 * ① 新建页与编辑页的 area 长文本字段挂按钮（三态文案 AI 生成/AI 优化/AI 生成中…），
 *    短文本字段（f.area 为假）不挂——事实性字段 AI 易编造；② 两页经 lib 封装
 * aiGenerateAnnouncementField 调接口；③ 接口路径必须在 /ai/ 前缀下——web 门户
 * proxy 慢档白名单按前缀 /api/ai/ 放行（LLM 调用最长 90s），挪到别的前缀会被
 * 默认档掐断成超时。页面带路由跑不了行为测试，用「读源码」守接线。
 */

function src(rel: string): string {
  return stripComments(readFileSync(new URL(rel, import.meta.url), "utf8"));
}

const newPage = src("../app/(main)/notice/new/page.tsx");
const editPage = src("../app/(main)/notice/[id]/page.tsx");
const apiLib = src("./api/announcement.ts");

for (const [name, page] of [["新建页", newPage], ["编辑页", editPage]] as const) {
  test(`${name}：area 长文本字段挂「AI 生成/优化」按钮（三态文案 + 仅 area）`, () => {
    assert.ok(page.includes("aiGenerateAnnouncementField"), `${name}应引入并调用 lib 封装`);
    assert.ok(
      page.includes("{f.area && (") && page.includes("onClick={() => aiGenerateField(f)}"),
      `${name}按钮应仅 f.area 时渲染并绑定 aiGenerateField`,
    );
    assert.ok(page.includes("'AI 生成中…'"), `${name}应有忙态文案`);
    assert.ok(page.includes("'AI 优化'"), `${name}应有有值态文案（AI 优化）`);
    assert.ok(page.includes("'AI 生成'"), `${name}应有空值态文案（AI 生成）`);
    assert.ok(
      page.includes("disabled={aiFieldBusy !== null}"),
      `${name}忙期间应禁用全部字段按钮（单飞）`,
    );
    // 上下文四件套：标题/类型/正文/已填兄弟字段
    assert.ok(page.includes("siblings: Object.fromEntries("), `${name}应携带已填兄弟字段作上下文`);
    assert.ok(
      page.includes("userFacingMessage(e, 'AI 生成失败，请稍后重试')"),
      `${name}失败提示应走 userFacingMessage 兜底`,
    );
  });
}

test("lib 封装：路径在 /ai/ 前缀下（proxy 慢档白名单按前缀放行，勿挪）", () => {
  assert.ok(
    apiLib.includes("api.post('/ai/announcement-field-generate', payload)"),
    "aiGenerateAnnouncementField 应 POST /ai/announcement-field-generate",
  );
});
