import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行
import { stripComments } from './__tests__/helpers/strip-comments.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const home = stripComments(readFileSync(join(__dirname, '../app/home-client.tsx'), 'utf8'), { keepLines: true });
const lib = stripComments(readFileSync(join(__dirname, 'announcements.ts'), 'utf8'), { keepLines: true });

test('取数密度：服务端预取与客户端补拉 pageSize 均为 10（原 5）', () => {
  assert.ok(lib.includes('pageSize=10') || lib.includes('pageSize: 10'), '服务端预取须 10');
  assert.match(home, /pageSize:\s*10/);
  assert.ok(!home.match(/pageSize:\s*5\b/), '客户端不得残留 5');
});

test('侧列不再 slice(0,3)：渲染除 featured 外全量', () => {
  assert.ok(!home.includes('.slice(0, 3)'));
});

test('三轮头版式：全宽精选富卡（摘要 320 字）＋两列公告卡片网格——无分栏、无内滚动', () => {
  assert.match(home, /announce-grid/);
  assert.match(home, /announce-card-title/);
  assert.match(home, /slice\(0, 320\)/, '精选富卡摘要恢复 320 字（内容填满不留白）');
  assert.ok(!home.includes('announce-featured-banner'), '横幅档退役');
  assert.ok(!home.includes('announce-side-list-scroll'), '不得有内滚动容器');
  assert.ok(!home.includes('lg:col-span-2'), '公告区不再左右分栏');
  assert.ok(!home.includes('.slice(0, 3)'));
});

test('公司色标：行内消费 buildCompanyColorMap', () => {
  assert.match(home, /buildCompanyColorMap/);
});
