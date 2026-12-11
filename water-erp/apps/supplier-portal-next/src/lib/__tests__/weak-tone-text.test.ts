/**
 * 开标大厅 / 多轮报价 / 中标通知书 / 公告详情的弱色文字（本地票 136s，2026-12-10；第二批同日——评审必改）。
 *
 * 这些页面是 Vue 迁移时按 Element Plus 的浅色调 1:1 复刻的，字色沿用了组件库的亮色调，落在真实底色上全都不足
 * 正文的 4.5:1（按计算颜色量）：
 *   多轮报价状态签（.rq-tag 行内四色，蓝底 #ecf5ff 上 1.99–2.80:1）、已提交/已截止提示条（.rq-alert 成功 3.20、
 *   警告 3.12）、开标大厅在场徽标（.presence 3.20）、唱标≠投递（.mismatch 2.19）、计数/阶段提示/空数据
 *   （#909399 系列 3.08）、中标通知书页字段名（text-gray-400 2.54）、公告详情 meta 信息签的字段名
 *   （--success 3.15 / --warning 2.55）。禁用输入框 #aaa（2.16）一并统一。
 *
 * 第二批（评审必改 1/2）：大厅页同时加载 opening.css 与 bid-components.css（后者在后，同名规则压过前者——
 * .empty 在 opening.css 的修法被压掉不生效，两份都要修）；大厅右栏聊天面板（bid-components.css）8 处、
 * 公告详情 .ann-alert--info（#909399 3.08，整句「公示期已过/已下线」）、大厅在场徽标断开/重连态
 * （行内 var(--danger) 压绿底 3.73，票面原文点过）、个人中心「临时供应商」横幅的警示文字
 * （text-[var(--warning)] 2.42，与已修的页脚提示同一个颜色）、多轮报价「已提交（密封中）」
 * （text-amber-600 3.19，与同行刚加深的「已截止」签成了两种琥珀）。
 *
 * 改法（与 136i/136q 同一条思路）：纯弱化灰一律改次级文字色 var(--fg-2)（白底 6.82:1；它自 2026-08-20
 * `3f7d7abf7` 起就是 --muted-foreground 的本体，早于 136q）；保留色调的地方（绿徽标、琥珀警示、状态签四色）
 * 把色调加深到实测 ≥4.6:1，底色、边框、布局都不动。公告详情的字段名不再按字段类型着色——
 * .meta-chip-label 统一 var(--fg-2)，行内的 metaLabelColor 与 style 一并删除（值一列 .meta-chip-value
 * 本就是 var(--foreground)；连带：政策类公告「文号」标签从 --brand〔6.12 本就达标〕跟着统一成灰）。
 *
 * 范围外、有意留下的弱色（别顺手加进黑名单）：
 *   - .hall-desc__group th 的 #8a97ab（2.75:1）——A-113 注释写「弱于法定行标签」，是否加深待另票裁定；
 *   - .hall-desc th / .hall-table th 的 #5a6d8a——实测 4.99 / 4.89:1，达标不动；
 *   - 结果卡的奖杯图标、个人中心横幅的三角警示图标（装饰性图标，口径：图标保留色调）；
 *   - text-danger 10 行（必填星号，--danger 白底 4.03）、text-[var(--danger)] 6 处（大厅解密卡/补传卡错误行等
 *     12px 白底 4.03）、公告详情 .ann-alert--danger（回收站失效公告整句 4.03，2026-11-16 用户裁定样式）——
 *     红色语义非本票色值，待统一裁定（.conn-disconnected 原在此列，二轮评审后与同屏徽标断开态统一为 #b3261e）；
 *   - 个人中心弹窗页脚 .crp-ft-h.ok 四态（--success 3.15）与证书页横幅 text-[var(--warning)]——
 *     令牌取色的整面问题（profile.css 约 20 条同类），待统一裁定另票。
 *
 * 这里用「读源码」守着：opening.css 与 bid-components.css 逐选择器锁值 + 全表扫弱色、round-quote 的
 * statusColors 整表锁值、award-letters 不许再出 text-gray-400、公告详情不许再有行内字段名着色、
 * 大厅徽标断开态不许再写 var(--danger)。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { stripComments } from './helpers/strip-comments';

const read = (rel: string): string => stripComments(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const openingCss = read('../../styles/pages/opening.css');
const bidComponentsCss = read('../../styles/pages/bid-components.css');

/** 某份 css 里某条规则（选择器原样，如 ".rq-input-number:disabled"）的 color 值；规则不在回 undefined */
function colorOf(css: string, selector: string): string | undefined {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const blocks = css.match(new RegExp(`${escaped}\\s*\\{[^}]*\\}`, 'g')) ?? [];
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
    assert.equal(colorOf(openingCss, selector), want, `opening.css 的 ${selector} 文字色应是 ${want}（136s 修后值；实测值见票证）`);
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

test('多轮报价页：statusColors 整表是加深后的值（多出的状态键也会被抓）', () => {
  const page = read('../../app/(main)/bids/[id]/round-quote/page.tsx');
  const block = /const\s+statusColors[^=]*=\s*\{([\s\S]*?)\}/.exec(page)?.[1];
  assert.ok(block, 'round-quote 页里找不到 statusColors 映射——若挪了位置，改这份用例的读取');
  const pairs = Object.fromEntries([...block.matchAll(/(\w+)\s*:\s*["']([^"']+)["']/g)].map((m) => [m[1], m[2]]));
  assert.deepEqual(
    pairs,
    { pending: 'var(--fg-2)', open: '#1e55a4', sealed: '#7a4d00', published: '#006731', closed: 'var(--fg-2)' },
    '状态签整表应为加深后的值（蓝 #1e55a4 / 琥珀 #7a4d00 / 绿 #006731，灰两态用 var(--fg-2)——#ecf5ff 底上 6.19–6.61:1）；多出的状态键只会让 deepEqual 不等',
  );
});

test('多轮报价页：statusColors 之外的源码里不许再写这批浅色（大小写都认）', () => {
  const page = read('../../app/(main)/bids/[id]/round-quote/page.tsx');
  const withoutMap = page.replace(/const\s+statusColors[^=]*=\s*\{[\s\S]*?\}/, '');
  for (const hex of ['#909399', '#409eff', '#e6a23c', '#67c23a', '#529b2e', '#b88230']) {
    assert.ok(!new RegExp(hex, 'i').test(withoutMap), `round-quote 页在 statusColors 之外还写着 ${hex}（大小写都算）`);
  }
});

test('多轮报价页：「已提交（密封中）」不再用 text-amber-600（3.19），与同行「已截止」签同一深琥珀', () => {
  const page = read('../../app/(main)/bids/[id]/round-quote/page.tsx');
  assert.equal(page.includes('text-amber-600'), false, 'round-quote 页还有 text-amber-600——与同行 #7a4d00 的「已截止」签成了两种琥珀');
  assert.ok(page.includes('text-[#7a4d00]'), '「已提交（密封中）」应与「已截止」签同用 text-[#7a4d00]');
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
  // 行内样式对象里任何位置写 color 都算（不只认 style={{ color 开头——写在后面的键漏检）；
  // 唯一豁免：详情头「项目编号」的 var(--brand)（6.12 达标，值强调不是弱色）
  for (const m of page.matchAll(/style=\{\{[^}]*\bcolor\s*:\s*([^,}]+)/g)) {
    const value = m[1].trim().replace(/^["']|["']$/g, '');
    assert.equal(value, 'var(--brand)', `公告详情还有行内 color：${value}——字段名着色已统一进 .meta-chip-label（唯一豁免 var(--brand) 达标 6.12）`);
  }
  const css = read('../../styles/pages/announcements.css');
  const label = /\.meta-chip-label\s*\{[^}]*\}/.exec(css)?.[0];
  assert.ok(label, 'announcements.css 里找不到 .meta-chip-label 规则');
  assert.equal(/(?<![\w-])color\s*:\s*var\(--fg-2\)/.test(label), true, '.meta-chip-label 的文字色应是 var(--fg-2)（白底 6.82:1）');
});

test('公告详情：.ann-alert--info 的整句提示（公示期已过/已下线）不再用 #909399（3.08），改次级文字色', () => {
  const css = read('../../styles/pages/announcements.css');
  assert.equal(colorOf(css, '.ann-alert--info'), 'var(--fg-2)', '.ann-alert--info 文字色应是 var(--fg-2)——整句「该公告公示期已过，不再显示公示内容」/「该公告已下线」是阅读文字');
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

test('大厅聊天面板（bid-components.css）：弱色按票修后的值落位（逐选择器锁值）', () => {
  // 大厅页第 31–32 行先引 opening.css、后引 bid-components.css——同名规则（.empty/.meta）后者压前者，
  // 两份都得修，否则 opening.css 的修法被压掉不生效（评审必改 1）
  const locks: Array<[string, string]> = [
    ['.conn', 'var(--fg-2)'],            // 面板头「实时连接」灰字，白系渐变底 6.8:1
    ['.conn-connected', '#015d2d'],      // 「实时」绿，白底 8.06:1（与 .presence 在线态同一深绿）
    ['.conn-reconnecting', '#895700'],   // 「正在重连」琥珀，白底 6.13:1（与 .mismatch 同一深琥珀）
    ['.conn-disconnected', '#b3261e'],   // 「已断开」深红，白底 6.54:1（二轮：与同屏标题栏徽标断开态同一状态同一红）
    ['.empty', 'var(--fg-2)'],           // 「暂无消息」；压过 opening.css 同名规则的正是这条
    ['.sys-tip', 'var(--fg-2)'],         // 系统消息（如「主持人已开启解密」），#f0f2f5 底 6.08:1
    ['.meta', 'var(--fg-2)'],            // 发言人·时间 11px，白底 6.82:1
    ['.muted-hint', '#895700'],          // 输入框上方提示，白底 6.13:1
    ['.cp-input:disabled', 'var(--fg-2)'], // 禁用输入框，#f5f7fa 底 6.35:1
  ];
  for (const [selector, want] of locks) {
    assert.equal(colorOf(bidComponentsCss, selector), want, `bid-components.css 的 ${selector} 文字色应是 ${want}（136s 第二批修后值）`);
  }
});

test('bid-components.css：文字 color 声明里不许再出现修掉的那批浅色（全表扫）', () => {
  const weak = ['#909399', '#999', '#999999', '#aaa', '#aaaaaa', '#529b2e', '#e6a23c', '#b88230', '#409eff', '#67c23a'];
  const found: string[] = [];
  for (const m of bidComponentsCss.matchAll(/(?<![\w-])color\s*:\s*([^;}]+)/g)) {
    const value = m[1].trim().toLowerCase();
    if (weak.includes(value)) found.push(value);
  }
  assert.deepEqual(found, [], `bid-components.css 的文字色里还有修掉的浅色（${[...new Set(found)].join('、')}）——白系底上不足 4.5:1`);
});

test('大厅页：在场徽标断开/重连态不再用行内 var(--danger) 压绿底（3.73），改深红 #b3261e（6.06）', () => {
  const page = read('../../app/(main)/my-bids/[projectId]/opening-hall/page.tsx');
  assert.ok(page.includes('#b3261e'), '大厅在场徽标断开/重连态应写 #b3261e（136i 先例深红，#f0f9eb 底 6.06:1）');
  // 只禁文字色键（color:）——解密状态签底色/边框的 color-mix(var(--danger)…) 属底色边框，口径不动
  assert.equal(/(?<![\w-])color\s*:\s*[^,}]*var\(--danger\)/.test(page), false, '大厅页还有行内 color: var(--danger) 作文字色（绿底上 3.73:1）');
});

test('个人中心：「临时供应商」横幅的警示文字不再用 text-[var(--warning)]（2.42），与页脚提示同一深琥珀', () => {
  const page = read('../../app/(main)/profile/page.tsx');
  // 横幅上的三角警示图标按口径保留色调（图标不动）——text-[var(--warning)] 这种写法整页只许剩那一处
  // （profile.css 里还有约 20 条 --success/--warning 令牌取色的文字规则，是已知整面问题、另票，这里只数这一种写法）
  const hits = (page.match(/text-\[var\(--warning\)\]/g) ?? []).length;
  assert.equal(hits, 1, `profile 页 text-[var(--warning)] 应只剩横幅图标 1 处（实得 ${hits}）——横幅文字「临时供应商」应改 text-[#895700]`);
  assert.ok(/<strong[^>]*text-\[#895700\][^>]*>/.test(page), '「临时供应商」强调字应使用 text-[#895700]');
});

test('个人中心：弹窗页脚「保存后立即生效（不走审核）」提示单独锁住（横幅那处满足不了这条）', () => {
  const page = read('../../app/(main)/profile/page.tsx');
  assert.ok(
    page.includes('ml-auto text-[11px] font-semibold text-[#895700]'),
    '页脚提示行应保持 ml-auto text-[11px] font-semibold text-[#895700]（横幅 strong 的写法满足不了这条锁）',
  );
});

test('announcements.css：文字 color 声明里不许出现修掉的那批浅色（全表扫）', () => {
  const css = read('../../styles/pages/announcements.css');
  const weak = ['#909399', '#999', '#999999', '#aaa', '#aaaaaa', '#529b2e', '#e6a23c', '#b88230', '#409eff', '#67c23a'];
  const found: string[] = [];
  for (const m of css.matchAll(/(?<![\w-])color\s*:\s*([^;}]+)/g)) {
    const value = m[1].trim().toLowerCase();
    if (weak.includes(value)) found.push(value);
  }
  assert.deepEqual(found, [], `announcements.css 的文字色里还有修掉的浅色（${[...new Set(found)].join('、')}）`);
});
