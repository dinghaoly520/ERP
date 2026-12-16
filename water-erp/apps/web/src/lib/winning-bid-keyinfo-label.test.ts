import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 中标公告关键信息「中标金额」标签随公示列模式（2026-12-08 用户裁定）：
 * 折扣比例/综合评分模式下四个出字面（:3005 管理端详情+公告查看页、:3002 公开门户、
 * :3004 供应商门户）的 bidder1Price 芯片标签随 metadata.bidderPriceMode 派生；
 * 该键已入公开投影白名单（否则门户拿不到模式恒回退中标金额）。
 */
const read = (p: string) => stripComments(readFileSync(new URL(p, import.meta.url), "utf8"));

const adminDetail = read("../app/(main)/notice/[id]/page.tsx");
const noticeView = read("../app/notice-view/[id]/page.tsx");

test("四个出字面：bidder1Price 标签按 bidderPriceMode 派生（折扣比例/综合评分/中标金额）", () => {
  const surfaces: Array<[string, string]> = [
    ["管理端详情芯片", adminDetail],
    ["公告查看页", noticeView],
    ["公开门户详情", "../../../public-portal/src/app/announcements/[id]/page.tsx"],
    ["供应商门户详情", "../../../supplier-portal-next/src/app/(main)/announcements/[id]/page.tsx"],
  ];
  for (const [name, pathOrSrc] of surfaces) {
    const src = pathOrSrc.includes("\n") ? pathOrSrc : read(pathOrSrc);
    assert.ok(
      src.includes("bidderPriceMode === 'discount'") || src.includes('bidderPriceMode === "discount"'),
      `${name}：折扣比例分支`,
    );
    assert.ok(
      /bidderPriceMode === ['"]score['"]/.test(src),
      `${name}：综合评分分支`,
    );
    // 缺省分支：派生表达式的回落值须是「中标金额」（按表达式整段匹配——「中标金额」在
    // 字段表别处也有，includes 满足不了「缺省标签是它」这件事）
    assert.ok(
      /bidderPriceMode === ['"]score['"]\s*\?\s*['"]综合评分['"]\s*:\s*['"]中标金额['"]/.test(src),
      `${name}：缺省中标金额`,
    );
  }
});

test("多家聚合：四面按中标行（bidderNWinner）聚合名称/价格，无标记回退第一家", () => {
  const surfaces: Array<[string, string]> = [
    ["管理端详情", "../app/(main)/notice/[id]/page.tsx"],
    ["公告查看页", "../app/notice-view/[id]/page.tsx"],
    ["公开门户", "../../../public-portal/src/app/announcements/[id]/page.tsx"],
    ["供应商门户", "../../../supplier-portal-next/src/app/(main)/announcements/[id]/page.tsx"],
  ];
  for (const [name, path] of surfaces) {
    const src = read(path);
    assert.ok(src.includes("bidder1Winner"), `${name}：读中标标记`);
    assert.ok(/marked(Winners)?\.length > 0 \? marked(Winners)?/.test(src), `${name}：无标记回退第一家`);
    assert.ok(/\.map\(\(r\) => r\.name\)\.join\(['"]、['"]\)/.test(src), `${name}：名称顿号聚合`);
  }
});

test("管理端编辑网格同口径（编辑表单里的「中标金额」标签也随模式）", () => {
  assert.ok(
    adminDetail.includes("type === 'WIN_BID_NOTICE'\n              ? TYPE_META[type].map((f) => f.key === 'bidder1Price'"),
    "编辑网格 bidder1Price 标签覆写",
  );
});
