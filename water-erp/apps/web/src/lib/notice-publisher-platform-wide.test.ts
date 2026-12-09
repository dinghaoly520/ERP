import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 发布单位 admin 可选「/」（平台级公告，2026-12-08 用户裁定三项口径）：
 * ① /notice/new admin 渲染原生 select（notice 域裁定：编写模块下拉保持原生）——
 *    「/（适用所有公司）」置顶 + 全部公司；② create 载荷按选择带 platformWide /
 *    publisherCompanyId（仅 admin、仅新建——update 不改归属）；③ 各展示面发布单位
 *    为空显示「/」。页面带路由与接口跑不了行为测试，用「读源码」守接线。
 */

function src(rel: string): string {
  return stripComments(readFileSync(new URL(rel, import.meta.url), "utf8"));
}

const newPage = src("../app/(main)/notice/new/page.tsx");

test("新建页：admin 渲染原生 select（含「/（适用所有公司）」置顶选项 + 公司列表）", () => {
  const selectHit = newPage.includes('value={publisherChoice ?? myCompanyId}');
  assert.ok(selectHit, "admin 的发布单位应为原生 select，选中值=显式选择 ?? 登录人公司");

  assert.ok(
    newPage.includes('<option value="__platform__">/（适用所有公司）</option>'),
    "「/（适用所有公司）」应为置顶选项（value=__platform__）",
  );
  assert.ok(
    /companies\.map\(\(?c\)?\s*=>\s*<option/.test(newPage),
    "公司列表应逐家渲染 option",
  );

  // 非 admin 维持只读展示（原 disabled input 分支仍在）
  const readonlyHit = newPage.includes("publisher || '账号未归属公司，发布后将无法标明'");
  assert.ok(readonlyHit, "非 admin 分支应保留只读展示登录人公司");
});

test("新建页：admin 才拉公司列表（/companies），非 admin 不拉", () => {
  const guardedFetch = /if \(me\?\.role !== 'admin'\) return;/.test(newPage);
  assert.ok(guardedFetch, "公司列表拉取应以 admin 角色为闸");
  assert.ok(newPage.includes("listPublisherCompanies()"), "页面经 lib 封装拉取公司列表");

  const apiLib = src("./api/announcement.ts");
  assert.ok(
    apiLib.includes("`${API_BASE}/companies`") || apiLib.includes("'/companies'"),
    "lib 层走 GET /companies",
  );
});

test("新建页：create 载荷按发布单位选择上送（仅新建——update 不改归属）", () => {
  const payloadHit = newPage.includes("payload.platformWide = true;") &&
    newPage.includes("payload.publisherCompanyId = publisherChoice;");
  assert.ok(payloadHit, "载荷应含 platformWide / publisherCompanyId 两个分支");

  const createOnly = /if \(!annId && isAdmin\) \{[\s\S]{0,400}platformWide/.test(newPage);
  assert.ok(createOnly, "发布单位选择只随 create 上送（annId 已存在走 update，不改归属）");
});

test("展示面：发布单位为空显示「/」（:3005 详情 + :3002 详情/列表卡×2/首页焦点位）", () => {
  const webDetail = src("../app/(main)/notice/[id]/page.tsx");
  assert.ok(
    webDetail.includes("{ann.companyName || '/'}"),
    ":3005 详情发布单位空时应显示 /",
  );

  const pubDetail = src("../../../public-portal/src/app/announcements/[id]/page.tsx");
  assert.ok(
    pubDetail.includes("{item.companyName || '/'}"),
    ":3002 详情发布单位空时应显示 /",
  );

  const pubList = src("../../../public-portal/src/app/announcements/page.tsx");
  const cardHits = pubList.split("\n").filter((l) => l.includes("{a.companyName || '/'}")).length;
  assert.equal(cardHits, 2, `:3002 列表卡两处发布单位空时应显示 /（实为 ${cardHits} 处）`);

  const home = src("../../../public-portal/src/app/home-client.tsx");
  assert.ok(
    home.includes("{featuredItem.companyName || '/'}"),
    ":3002 首页焦点位发布单位空时应显示 /（此前 null 渲染为空白）",
  );
});
