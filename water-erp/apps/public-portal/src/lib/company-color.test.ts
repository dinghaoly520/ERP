import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行
import { buildCompanyColorMap, COMPANY_PALETTE } from './company-color.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));

test('canon 序分配：集团第一、设计第二，色板依序；同集合两次构建结果一致（输入序无关）', () => {
  const names = ['四川水发建设有限公司', '四川省水利发展集团有限公司', '四川水发勘测设计研究有限公司'];
  const m = buildCompanyColorMap(names);
  assert.equal([...m.keys()][0], '四川省水利发展集团有限公司');
  assert.equal([...m.keys()][1], '四川水发勘测设计研究有限公司');
  assert.equal(m.get('四川省水利发展集团有限公司'), COMPANY_PALETTE[0]);
  assert.equal(m.get('四川水发勘测设计研究有限公司'), COMPANY_PALETTE[1]);
  assert.deepEqual(buildCompanyColorMap([...names].reverse()), m);
});

test('页内零撞色：≤16 家互异；>16 循环色板', () => {
  const names = Array.from({ length: 16 }, (_, i) => `公司${i}号`);
  const colors = [...buildCompanyColorMap(names).values()];
  assert.equal(new Set(colors).size, 16);
  // canon 排序会重排输入序——循环性质按「18 家只有 16 种颜色」断言，不锚定具体两家
  const more = Array.from({ length: 18 }, (_, i) => `公司${i}号`);
  const mm = buildCompanyColorMap(more);
  assert.equal(mm.size, 18);
  assert.equal(new Set(mm.values()).size, 16);
});

test('空名/null/undefined 剔除；空集返回空 Map', () => {
  assert.equal(buildCompanyColorMap([null, undefined, '', '  ', '甲公司']).size, 1);
  assert.equal(buildCompanyColorMap([]).size, 0);
});

test('色板与 :3005 company-tag 逐字一致（16 色 oklch，防跨门户漂移）', () => {
  const web = readFileSync(join(__dirname, '../../../web/src/components/company/company-tag.tsx'), 'utf8');
  const m = web.match(/COMPANY_PALETTE = \[([\s\S]*?)\] as const/);
  assert.ok(m, ':3005 色板源码缺失');
  const webColors = [...m[1].matchAll(/"(oklch\([^"]+\))"/g)].map(x => x[1]);
  assert.equal(webColors.length, 16);
  assert.deepEqual([...COMPANY_PALETTE], webColors);
});
