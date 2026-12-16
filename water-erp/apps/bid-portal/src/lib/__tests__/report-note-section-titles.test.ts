// apps/bid-portal/src/lib/__tests__/report-note-section-titles.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { stripComments } from './helpers/strip-comments.ts';

/**
 * 评标签字 tab「报告附注」弹窗的十节标题，须与评标签字包 docx（apps/api 的 bid-sign-packet-docx.service，
 * 主报告 buildMainReport 的 h2）逐字一致：附注按节写入，弹窗里的节名就是主持人在纸质评标报告上看到的那一行
 * （术语基线第 8 节；2026-12-16 法定表述同步了四、五、八节，旧的三条标题是四、投标一览表／五、废标情况说明／
 * 八、排序结果与推荐中标候选人名单）。键 一～十 与后端白名单对应，不在本用例改动范围。
 * 读源码守卫：两处任一方改了标题没同步另一方即红。
 */

const tabSrc = stripComments(readFileSync(new URL('../../components/workspace/signing-tab.tsx', import.meta.url), 'utf8'));
const docxSrc = stripComments(readFileSync(new URL('../../../../api/src/bid/bid-sign-packet-docx.service.ts', import.meta.url), 'utf8'));

/** signing-tab 的 REPORT_NOTE_ROWS：section 与 label，按数组顺序 */
function noteRows(src: string): Array<{ section: string; label: string }> {
  const start = src.indexOf('const REPORT_NOTE_ROWS');
  assert.ok(start >= 0, 'signing-tab.tsx 里找不到 REPORT_NOTE_ROWS');
  const end = src.indexOf('];', start);
  assert.ok(end > start, 'REPORT_NOTE_ROWS 没有收尾');
  return [...src.slice(start, end).matchAll(/\{\s*section:\s*'([^']+)'\s*,\s*label:\s*'([^']+)'\s*\}/g)]
    .map((m) => ({ section: m[1]!, label: m[2]! }));
}

/** 主报告的十节 h2 标题，按出现顺序 */
function reportHeadings(src: string): string[] {
  return [...src.matchAll(/this\.h2\('([一二三四五六七八九十]、[^']+)'\)/g)].map((m) => m[1]!);
}

test('REPORT_NOTE_ROWS 一～十节齐全，键按序不变，标题以自己的序号开头', () => {
  const rows = noteRows(tabSrc);
  assert.deepEqual(rows.map((r) => r.section), ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十']);
  for (const r of rows) assert.ok(r.label.startsWith(`${r.section}、`), `${r.section} 节的标题应以「${r.section}、」开头`);
});

test('附注弹窗的十节标题与评标签字包主报告的 h2 逐字一致（四、五、八节 2026-12-16 同步法定表述）', () => {
  const labels = noteRows(tabSrc).map((r) => r.label);
  const headings = reportHeadings(docxSrc);
  assert.equal(headings.length, 10, `主报告应有十个节标题，实际 ${headings.length}`);
  assert.deepEqual(labels, headings);
  for (const stale of ['四、投标一览表', '五、废标情况说明', '八、排序结果与推荐中标候选人名单']) {
    assert.ok(!tabSrc.includes(stale), `附注弹窗仍留着旧标题「${stale}」`);
  }
});
