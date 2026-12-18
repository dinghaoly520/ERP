import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 采购文件「可见范围」选择已删（2026-12-18 用户裁定）：:3005 信息发布中心公告编辑的
 * 采购文件段（上传表单与「修改配置」区）不再提供 公开/邀请 下拉与邀请供应商勾选——
 * 公告级可见范围 2026-11-06 已固定全部可见、邀请型项目的采购文件不经公告轨，此段
 * 上传恒 OPEN；保存配置只改下载方式、不发送 accessScope（存量 INVITED 文档的范围与
 * 白名单原样保留，不悄悄放宽受众）。后端 accessScope 能力不动（供应商门户受邀项目
 * 读端照常），仅此入口收掉。组件带加密上传链路跑不了行为测试，读源码守接线。
 */

const src = stripComments(
  readFileSync(
    new URL("../components/notice/bid-doc-edit-section.tsx", import.meta.url),
    "utf8",
  ),
);

const bidDocSection = src.slice(
  src.indexOf("export function BidDocEditSection"),
  src.indexOf("export function AddendumRefDocSection"),
);

test("「可见范围」下拉与邀请供应商勾选列表不再出现", () => {
  assert.ok(!src.includes("可见范围"), "不再有「可见范围」标签");
  assert.ok(!src.includes("INVITED"), "不再有 INVITED 分支/状态/供应商勾选");
});

test("上传恒公开（OPEN）", () => {
  const doUpload = bidDocSection.slice(
    bidDocSection.indexOf("const doUpload"),
    bidDocSection.indexOf("/** 展开配置区前"),
  );
  assert.ok(doUpload.includes("accessScope: 'OPEN'"), "上传载荷钉 OPEN");
  assert.ok(!doUpload.includes("allowedSupplierIds"), "上传不带白名单");
});

test("保存配置只改下载方式——不发送 accessScope/allowedSupplierIds", () => {
  const saveConfig = bidDocSection.slice(
    bidDocSection.indexOf("const saveConfig"),
    bidDocSection.indexOf("const confirmPay"),
  );
  assert.ok(
    !saveConfig.includes("accessScope"),
    "不发送 accessScope（存量 INVITED 文档不动范围）",
  );
  assert.ok(!saveConfig.includes("allowedSupplierIds"), "不发送白名单");
});
