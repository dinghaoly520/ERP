/**
 * 邀请轨迹动作标签完整性闸（2026-12-04 用户裁定：轨迹处不允许出现英文）。
 *
 * 背景：轨迹渲染器有两份（专家详情页 /expert/[id] 与抽取页 /expert/extract），动作标签各自
 * 内联一份——2026-12-04 抽取页补了 NOTIFIED 与未知动作兜底，详情页漏改，连拒预警通知的
 * 跳转目标页每条「发出通知」留痕整行裸显英文 NOTIFIED。本闸读两份源码，钉住三件事：
 * - 后端 ExpertInvitationLog 全量动作值（NOTIFIED/RESPONDED/AUTO_DECLINED/STAFF_MARKED/
 *   PROMOTED/SWAP_OUT/SWAP_IN）在两份渲染器里都有中文标签——后端新增动作而页面漏配会红；
 * - 未知动作不得裸显代码（两页兜底都是「系统操作」，不再 `?? t.action`）；
 * - 轨迹里的状态流转统一「无法到场」（declined；2026-12-04 抽取页统一后的同一口径）。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const SRC = fileURLToPath(new URL('../../', import.meta.url));

/** 去注释（与 refresh-button-wording.test.ts 同款）：块注释里若写着动作值，不算页面真的配了标签 */
const stripComments = (src: string) => src
  .replace(/^[ \t]*\/\/.*$/gm, '')
  .replace(/\{\/\*[\s\S]*?\*\/\}/g, (m) => m.replace(/[^\n]/g, ''))
  .replace(/(?<![A-Za-z0-9*])\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ''));

/** 后端 ExpertInvitationLog 会写入的全部动作值（apps/api 各写点枚举；新增写点须同步这里） */
const TRAIL_ACTIONS = ['NOTIFIED', 'RESPONDED', 'AUTO_DECLINED', 'STAFF_MARKED', 'PROMOTED', 'SWAP_OUT', 'SWAP_IN'] as const;

const TRAIL_RENDERERS = [
  'src/app/(main)/expert/[id]/page.tsx',
  'src/app/(main)/expert/extract/page.tsx',
];

for (const rel of TRAIL_RENDERERS) {
  test(`${rel}：轨迹动作全覆盖（后端全量动作值都有中文标签）`, () => {
    const src = stripComments(readFileSync(join(SRC, rel), 'utf8'));
    for (const action of TRAIL_ACTIONS) {
      // 「ACTION: '中文'」形态——详情页是 JSX 内联对象、抽取页是 TRAIL_ACTION_LABEL 常量，同一正则都命中
      assert.match(
        src,
        new RegExp(`${action}\\s*:\\s*['"][^'"]*[^\\x00-\\x7f][^'"]*['"]`),
        `${action} 缺中文标签（或标签是纯英文）——轨迹处不允许出现英文（2026-12-04 用户裁定）`,
      );
    }
  });

  test(`${rel}：未知动作不裸显代码（兜底「系统操作」，无 \`?? t.action\` 形态）`, () => {
    const src = stripComments(readFileSync(join(SRC, rel), 'utf8'));
    assert.ok(!src.includes('?? t.action'), '未知动作兜底须为中文「系统操作」，不得回退裸代码');
    assert.ok(src.includes("'系统操作'"), '须有「系统操作」兜底');
  });

  test(`${rel}：轨迹状态流转 declined 统一「无法到场」`, () => {
    const src = stripComments(readFileSync(join(SRC, rel), 'utf8'));
    // 只查状态标签映射（declined → …），句子里的「无法参加」（候补通知模板、补选说明等）不在此列
    assert.ok(!/'declined'\s*\?\s*'无法参加'/.test(src), 'declined 状态标签不得写「无法参加」——统一「无法到场」（2026-12-04 抽取页统一后的口径）');
    assert.match(src, /===\s*'declined'\s*\?\s*'无法到场'/, 'declined 状态标签须为「无法到场」');
  });
}
