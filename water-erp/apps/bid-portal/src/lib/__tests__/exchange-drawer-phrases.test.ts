// apps/bid-portal/src/lib/__tests__/exchange-drawer-phrases.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { stripComments } from './helpers/strip-comments.ts';

/**
 * 主持人常用语的浏览器本地记忆按稳定 id 记删除（2026-12-16）：此前按原文记，内置语改措辞或换个项目
 * （文件称谓从「标书」变「响应文件」）后，删过的常用语会重新出现、旧原文成为无主条目。
 * 读源码守卫：内置语每条带「分组序号:条目序号」的 id；删除记 id；存储键升到 v2 并带 v1（原文）迁移。
 */
const src = stripComments(readFileSync(new URL('../../components/bid/exchange-drawer.tsx', import.meta.url), 'utf8'));

test('内置常用语每条都有位置 id（分组序号:条目序号），同一分组内序号连续', () => {
  const ids = [...src.matchAll(/\{ id: '(\d+):(\d+)', text:/g)].map((m) => [Number(m[1]), Number(m[2])]);
  assert.ok(ids.length >= 18, `内置语条数应在 18 以上，实际 ${ids.length}`);
  const perGroup = new Map<number, number[]>();
  for (const [g, i] of ids) perGroup.set(g, [...(perGroup.get(g) ?? []), i]);
  for (const [g, list] of perGroup) assert.deepEqual(list, list.map((_, k) => k), `分组 ${g} 的条目序号应从 0 连续`);
  assert.deepEqual([...perGroup.keys()].sort(), [...perGroup.keys()].sort((a, b) => a - b));
  assert.deepEqual([...perGroup.keys()], Array.from({ length: perGroup.size }, (_, k) => k));
});

test('删除内置语记 id、渲染按 id 剔除；存储键 v2，并带 v1 原文迁移', () => {
  assert.ok(src.includes('const next = [...hiddenBuiltin, item.id];'), '删除内置语时记 id');
  assert.ok(src.includes('g.items.filter(it => !hiddenBuiltin.includes(it.id))'), '渲染按 id 剔除');
  assert.ok(src.includes("const PHRASES_STORAGE_KEY = 'bid-portal.host-phrases.v2';"), '存储键升到 v2');
  assert.ok(src.includes("const PHRASES_STORAGE_KEY_V1 = 'bid-portal.host-phrases.v1';"), '仍认 v1');
  assert.ok(src.includes('function migrateHiddenTexts('), 'v1 原文转 id 的迁移函数在');
  assert.ok(src.includes("for (const doc of ['响应文件', '标书', '投标文件'])"), '迁移按三种称谓各对一次');
  assert.ok(!src.includes('[...hiddenBuiltin, item.text]'), '不再按原文记');
});
