import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripComments } from "./__tests__/helpers/strip-comments";

/**
 * 条目选择器内嵌维护（2026-12-08 用户裁定）：采购文件编写等处点开的
 * 联系人/开标地点/监督举报选择弹窗，leader/admin 可直接新增/删除/编辑条目——
 * 与公司信息管理同一数据源（create 与 delete 与 update API + 缓存作废 + 重拉），天然同步。
 * 组件带接口跑不了行为测试，用「读源码」守接线。
 */

function src(rel: string): string {
  return stripComments(readFileSync(new URL(rel, import.meta.url), "utf8"));
}

const purchaserPicker = src("../components/tender-write/purchaser-picker-dialog.tsx");
const entryPicker = src("../components/tender-write/company-entry-picker-dialog.tsx");

/** 与后端条目写权限（@Roles('leader','admin')）及公司信息管理页一致的维护权判定 */
const ROLE_GATE = /me\?\.role === 'leader' \|\| me\?\.role === 'admin'/;

/** 从源码中切出某函数体文本块（从声明行到下一个同缩进闭括号前的近似段） */
function fnBlock(source: string, decl: string): string {
  const start = source.indexOf(decl);
  assert.ok(start >= 0, `源码应有函数 ${decl}`);
  return source.slice(start, start + 1600);
}

test("采购人选择器：admin/leader 可新增（成功即自动选中回填）、删除与编辑", () => {
  assert.ok(ROLE_GATE.test(purchaserPicker), "维护权判定应为 leader ∪ admin（与后端写权限一致）");
  assert.ok(purchaserPicker.includes("createPurchaser("), "新增走 createPurchaser");
  assert.ok(purchaserPicker.includes("deletePurchaser("), "删除走 deletePurchaser");
  assert.ok(purchaserPicker.includes("updatePurchaser("), "编辑走 updatePurchaser");
  assert.ok(purchaserPicker.includes("fetchCurrentUser"), "角色从登录态获取");

  // 添加成功即自动选中回填（省一次点击）——submitAdd 内 create 之后调 onSelect
  const addBlock = fnBlock(purchaserPicker, "const submitAdd = async () => {");
  assert.ok(
    addBlock.indexOf("await createPurchaser(") >= 0 && addBlock.indexOf("onSelect(") > addBlock.indexOf("await createPurchaser("),
    "submitAdd 内新增成功后应调用 onSelect 回填",
  );
});

test("条目选择器（地点/监督举报）：admin/leader 可新增（成功即选中）、删除与编辑", () => {
  assert.ok(ROLE_GATE.test(entryPicker), "维护权判定应为 leader ∪ admin");
  assert.ok(entryPicker.includes("createPlace(") && entryPicker.includes("deletePlace("), "地点走 createPlace/deletePlace");
  assert.ok(entryPicker.includes("createSupervision(") && entryPicker.includes("deleteSupervision("), "监督举报走 createSupervision/deleteSupervision");
  assert.ok(entryPicker.includes("updatePlace(") && entryPicker.includes("updateSupervision("), "编辑走 updatePlace/updateSupervision");
  assert.ok(entryPicker.includes("fetchCurrentUser"), "角色从登录态获取");

  const addBlock = fnBlock(entryPicker, "const submitAdd = async () => {");
  const placeCreate = addBlock.indexOf("await createPlace(");
  const placeSelect = addBlock.indexOf("onSelectPlace?.(");
  const supCreate = addBlock.indexOf("await createSupervision(");
  const supSelect = addBlock.indexOf("onSelectSupervision?.(");
  assert.ok(placeCreate >= 0 && placeSelect > placeCreate, "place 新增成功后应自动选中回填");
  assert.ok(supCreate >= 0 && supSelect > supCreate, "supervision 新增成功后应自动选中回填");
});

test("两组件：删除为行内二次确认（确认态行内红按钮，非 window.confirm/alert）", () => {
  for (const [name, source] of [["采购人", purchaserPicker], ["条目", entryPicker]] as const) {
    assert.ok(
      source.includes("confirmRemoveId") && source.includes("确认删除"),
      `${name}选择器应有行内二次确认（confirmRemoveId + 确认删除按钮）`,
    );
    assert.ok(!source.includes("window.confirm"), `${name}选择器不得用 window.confirm`);
  }
});

test("两组件：增删改后重拉列表（会话缓存已由 API 层作废）", () => {
  for (const [name, source] of [["采购人", purchaserPicker], ["条目", entryPicker]] as const) {
    const reloadFn = source.includes("const reload") && source.includes("reload()");
    assert.ok(reloadFn, `${name}选择器增删改后应经 reload() 重拉条目`);
  }
});

test("两组件：表单字段与公司信息管理同款（必填闸在提交前）；编辑预填现值", () => {
  assert.ok(purchaserPicker.includes("请填写姓名"), "采购人新增/编辑必填姓名");
  assert.ok(entryPicker.includes("请填写地址"), "地点新增/编辑必填地址");
  assert.ok(entryPicker.includes("请填写监督人"), "监督举报新增/编辑必填监督人");

  // 编辑入口预填现值（点编辑把条目值灌进表单）
  assert.ok(purchaserPicker.includes("startEdit"), "采购人选择器应有编辑入口 startEdit");
  assert.ok(entryPicker.includes("startEdit"), "条目选择器应有编辑入口 startEdit");
});
