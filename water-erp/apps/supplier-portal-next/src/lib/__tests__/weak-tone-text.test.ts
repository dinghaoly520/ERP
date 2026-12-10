/**
 * 开标大厅 / 多轮报价 / 中标通知书 / 公告详情的弱色文字（本地票 136s，2026-12-10）。
 *
 * 这些页面是 Vue 迁移时按 Element Plus 的浅色调 1:1 复刻的，字色沿用了组件库的亮色调，落在真实底色上全都不足
 * 正文的 4.5:1（按计算颜色量）：
 *   多轮报价状态签（.rq-tag 行内四色，蓝底 #ecf5ff 上 1.99–2.80:1）、已提交/已截止提示条（.rq-alert 成功 3.20、
 *   警告 3.12）、开标大厅在场徽标（.presence 3.20）、唱标≠投递（.mismatch 2.19）、计数/阶段提示/空数据
 *   （#909399 系列 3.08）、中标通知书页字段名（text-gray-400 2.54）、公告详情 meta 信息签的字段名
 *   （--success 3.15 / --warning 2.55，编号 --brand 6.12 本就达标）。禁用输入框 #aaa（2.4 上下）一并统一。
 *
 * 改法（与 136i/136q 同一条思路）：纯弱化灰一律改次级文字色 var(--fg-2)（白底 6.82:1，136q 起它也是
 * --muted-foreground 的本体）；保留色调的地方（绿徽标、琥珀警示、状态签四色）把色调加深到实测 ≥4.6:1，
 * 底色、边框、布局都不动。公告详情的字段名不再按字段类型着色——.meta-chip-label 统一 var(--fg-2)，
 * 行内的 metaLabelColor 与 style 一并删除（值一列 .meta-chip-value 本就是 var(--foreground)）。
 *
 * 范围外、有意留下的弱色（别顺手加进黑名单）：
 *   - .hall-desc__group th 的 #8a97ab（2.75:1）——A-113 注释写明「弱于法定行标签」是有意设计，是否加深待另票裁定；
 *   - .hall-desc th / .hall-table th 的 #5a6d8a——实测 4.99 / 4.89:1，达标不动；
 *   - 结果卡的奖杯图标（装饰性，用户裁定豁免）。
 *
 * 这里用「读源码」守着：opening.css 逐选择器锁值 + 全表扫弱色、round-quote 的 statusColors 四色锁值、
 * award-letters 不许再出 text-gray-400、公告详情不许再有行内字段名着色。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { stripComments } from './helpers/strip-comments';

const read = (rel: string): string => stripComments(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const openingCss = read('../../styles/pages/opening.css');

/** opening.css 里某条规则（选择器原样，如 ".rq-input-number:disabled"）的 color 值；规则不在回 undefined */
function colorOf(selector: string): string | undefined {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const blocks = openingCss.match(new RegExp(`${escaped}\\s*\\{[^}]*\\}`, 'g')) ?? [];
  const colors = blocks
    .map((b) => /(?<![\w-])color\s*:\s*([^;}]+)/.exec(b)?.[1]?.trim())
    .filter((v): v is string => v !== undefined);
  return colors.length === 1 ? colors[0] : colors.length > 1 ? colors.join(' | ') : undefined;
}

test('opening.css：弱色文字按票修后的值落位（逐选择器锁值）', () => {
  // [选择器, 期望 color]——对比度实测（计算色、对各自的底）写在行尾注释里
  const locks: Array<[string, string]> = [
    ['.presence', '#015d2d'],           // 在线徽标：绿加深，底 #f0f9eb 上 7.44:1
    ['.presence .num', '#015d2d'],      // 同上（数字加粗同色）
    ['.records-count', 'var(--fg-2)'],  // 「N 条」计数，白底 6.82:1
    ['.stage-hint', 'var(--fg-2)'],     // 阶段提示
    ['.empty', 'var(--fg-2)'],          // 空态
    ['.mismatch', '#895700'],           // 唱标≠投递：琥珀加深，白底 6.13:1
    ['.hall-table-empty', 'var(--fg-2)'], // 表格空数据
    ['.rq-tag--info-plain', 'var(--fg-2)'], // 「已锁定·不可修改」，#f0f9eb 上 6.32:1
    ['.rq-alert--success', '#015d2d'],  // 已提交报价条，#f0f9eb 上 7.44:1
    ['.rq-alert--warning', '#7a4d00'],  // 本轮已截止条，#fdf6ec 上 6.78:1
    ['.rq-input-number:disabled', 'var(--fg-2)'], // 禁用输入框（WCAG 有豁免，一并统一）
  ];
  for (const [selector, want] of locks) {
    assert.equal(colorOf(selector), want, `opening.css 的 ${selector} 文字色应是 ${want}（136s 修后值；实测值见票证）`);
  }
});

test('opening.css：文字 color 声明里不许再出现修掉的那批浅色（全表扫）', () => {
  const weak = ['#909399', '#999', '#999999', '#aaa', '#aaaaaa', '#529b2e', '#e6a23c', '#b88230', '#409eff', '#67c23a'];
  const found: string[] = [];
  for (const m of openingCss.matchAll(/(?<![\w-])color\s*:\s*([^;}]+)/g)) {
    const value = m[1].trim().toLowerCase();
    if (weak.includes(value)) found.push(value);
  }
  assert.deepEqual(found, [], `opening.css 的文字色里还有修掉的浅色（${[...new Set(found)].join('、')}）——白底/浅底上不足 4.5:1`);
});

test('多轮报价页：statusColors 四色是加深后的值（pending/closed 用次级文字色）', () => {
  const page = read('../../app/(main)/bids/[id]/round-quote/page.tsx');
  const block = /const\s+statusColors[^=]*=\s*\{([\s\S]*?)\}/.exec(page)?.[1];
  assert.ok(block, 'round-quote 页里找不到 statusColors 映射——若挪了位置，改这份用例的读取');
  const entry = (key: string): string | undefined => new RegExp(`${key}\\s*:\\s*["']([^"']+)["']`).exec(block)?.[1];
  assert.deepEqual(
    { pending: entry('pending'), open: entry('open'), sealed: entry('sealed'), published: entry('published'), closed: entry('closed') },
    { pending: 'var(--fg-2)', open: '#1e55a4', sealed: '#7a4d00', published: '#006731', closed: 'var(--fg-2)' },
    '状态签四色应为加深后的值（蓝 #1e55a4 / 琥珀 #7a4d00 / 绿 #006731，灰两态用 var(--fg-2)——#ecf5ff 底上 6.19–6.61:1）',
  );
});

test('多轮报价页：statusColors 之外的源码里不许再写这批浅色', () => {
  const page = read('../../app/(main)/bids/[id]/round-quote/page.tsx');
  const withoutMap = page.replace(/const\s+statusColors[^=]*=\s*\{[\s\S]*?\}/, '');
  for (const hex of ['#909399', '#409eff', '#e6a23c', '#67c23a', '#529b2e', '#b88230']) {
    assert.ok(!withoutMap.includes(hex), `round-quote 页在 statusColors 之外还写着 ${hex}`);
  }
});

test('中标通知书页：字段名不再用 text-gray-400（白底 2.54:1），改次级文字色', () => {
  const page = read('../../app/(main)/award-letters/page.tsx');
  assert.equal(page.includes('text-gray-400'), false, 'award-letters 页还有 text-gray-400——字段名读不清（2.54:1），改 text-muted-foreground');
  const muted = (page.match(/text-muted-foreground/g) ?? []).length;
  assert.ok(muted >= 5, `award-letters 页字段名应有至少 5 处 text-muted-foreground（实得 ${muted}）`);
});

test('公告详情：字段名不再按类型行内着色，.meta-chip-label 统一次级文字色', () => {
  const page = read('../../app/(main)/announcements/[id]/page.tsx');
  assert.equal(page.includes('metaLabelColor'), false, '公告详情还有 metaLabelColor——--success/--warning 作字段名文字只有 2.55–3.15:1，已统一进 .meta-chip-label');
  assert.equal(/style=\{\{\s*color/.test(page), false, '公告详情还有行内 color 样式');
  const css = read('../../styles/pages/announcements.css');
  const label = /\.meta-chip-label\s*\{[^}]*\}/.exec(css)?.[0];
  assert.ok(label, 'announcements.css 里找不到 .meta-chip-label 规则');
  assert.equal(/(?<![\w-])color\s*:\s*var\(--fg-2\)/.test(label), true, '.meta-chip-label 的文字色应是 var(--fg-2)（白底 6.82:1）');
});

test('公告列表：置顶/已结束徽标的弱色变体仍是令牌取色（--muted-foreground 已别名 --fg-2，实测 5.64:1）', () => {
  const page = read('../../app/(main)/announcements/page.tsx');
  assert.ok(page.includes(`color: 'var(--muted-foreground)'`), '公告列表「已结束」徽标的 muted 变体应继续用 var(--muted-foreground) 取色');
});

test('警示小字不再用 text-warning（--warning 白底 2.55:1），改深琥珀 #895700（白底 6.13:1）', () => {
  const files = [
    '../../app/(main)/my-bids/[projectId]/opening-hall/page.tsx', // 异议弹窗「请填写异议原因」
    '../../app/(main)/profile/page.tsx',                          // 「保存后立即生效（不走审核）」提示
  ];
  for (const rel of files) {
    const page = read(rel);
    assert.equal(page.includes('text-warning'), false, `${rel} 还有 text-warning 作文字色（白底 2.55:1）`);
    assert.ok(page.includes('text-[#895700]'), `${rel} 警示小字应是 text-[#895700]（与 .mismatch 同一深琥珀）`);
  }
});
