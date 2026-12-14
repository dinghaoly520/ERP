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

/* ═══ 136v（2026-12-14 用户裁定 A）：个人中心 --success/--warning 令牌取色文字的整面收口 ═══
 * 现状：profile.css 约 20 条 color: var(--success/--warning)（白底 3.15 / 2.55，浅底更低），
 * 证书页横幅 text-[var(--warning)] 同族。裁定 A＝门户加一对深色文字令牌整面替换：
 *   --success-text: #006731（白底 7.04 / --surface 6.74 / success-soft 12% 上 6.24）
 *   --warning-text: #7a4d00（白底 7.27 / warning-soft 14% 上 6.47 / 8% tint 上 6.81）
 * 136s 已落的字面深值（#015d2d/#895700 等）不动——两套并存，令牌为后续正路。
 * 图标按 136s 口径保留色调（横幅三角、Landmark、selftest 勾/警图标不换）。 */
const globalsCss = read('../../app/globals.css');
const profileCss = read('../../styles/pages/profile.css');

test('136v：globals.css 定义深色文字令牌对，且落在定义 --success/--warning 的生效 :root 层', () => {
  // 门户双 :root 层——后层赢（先例：改第一层无效）；令牌必须与 --success/--warning 同层
  const roots = globalsCss.match(/:root\s*\{[^}]*\}/g) ?? [];
  const layers = roots.filter((b) => /--success:\s*oklch/.test(b));
  assert.ok(layers.length >= 1, 'globals.css 里找不到定义 --success 的 :root 层');
  const winning = layers[layers.length - 1];
  assert.ok(/--success-text:\s*#006731/.test(winning), '生效 :root 层应定义 --success-text: #006731（全底 ≥6.2:1）');
  assert.ok(/--warning-text:\s*#7a4d00/.test(winning), '生效 :root 层应定义 --warning-text: #7a4d00（全底 ≥6.4:1）');
});

test('136v：profile.css 文字色不再直接取 --success/--warning（整面换 -text 令牌）', () => {
  const offenders = [...profileCss.matchAll(/(?<![\w-])color\s*:\s*var\(--(?:success|warning)\)/g)].map((m) => m[0]);
  assert.deepEqual(offenders, [], `profile.css 还有 ${offenders.length} 处 color: var(--success/--warning)（白底 2.55–3.15:1）——应换 var(--success-text/--warning-text)`);
});

test('136v：profile.css 深色文字令牌用量 ≥ 19（防只改零星几处）', () => {
  const used = (profileCss.match(/(?<![\w-])color\s*:\s*var\(--(?:success|warning)-text\)/g) ?? []).length;
  assert.ok(used >= 19, `profile.css 应用 -text 令牌的文字规则应 ≥19（实得 ${used}）`);
});

test('136v：profile.css 关键选择器逐个锁值', () => {
  const locks: Array<[string, string]> = [
    ['.crp-ft-h.ok', 'var(--success-text)'],            // 弹窗页脚提示（136s 实测 3.15）
    ['.crp-cc-hint', 'var(--warning-text)'],            // 联系人提示小字（136s 实测 2.4，11px）
    ['.qual-status-badge.approved', 'var(--success-text)'],
    ['.qual-status-badge.pending', 'var(--warning-text)'],
    ['.reason-card.warning', 'var(--warning-text)'],
  ];
  for (const [sel, want] of locks) {
    assert.equal(colorOf(profileCss, sel), want, `profile.css 的 ${sel} 文字色应是 ${want}`);
  }
});

test('136v：证书页横幅与 CA 组件的文字换 -text 令牌（图标按口径保留色调）', () => {
  // [文件, 允许剩余的 text-[var(--warning)] 次数, 允许剩余的 text-[var(--success)] 次数, 应出现的 -text 写法]
  const expects: Array<[string, number, number, string]> = [
    ['../../app/(main)/profile/ukey/page.tsx', 0, 0, 'text-[var(--warning-text)]'],            // 横幅整句文字
    ['../../components/profile/ca-selftest-dialog.tsx', 1, 1, 'text-[var(--warning-text)]'],   // 勾/警两图标保留，横幅文字换
    ['../../components/ca-login-card.tsx', 0, 0, 'text-[var(--success-text)]'],                // 「已绑定」状态行文字
    ['../../components/ca-binding-wizard.tsx', 0, 0, 'text-[var(--success-text)]'],            // 绑定面板状态行（expired 分支用 warning-text）
  ];
  for (const [rel, warnMax, succMax, mustHave] of expects) {
    const src = read(rel);
    const warn = (src.match(/text-\[var\(--warning\)\]/g) ?? []).length;
    const succ = (src.match(/text-\[var\(--success\)\]/g) ?? []).length;
    assert.ok(warn <= warnMax, `${rel}：text-[var(--warning)] 应 ≤${warnMax}（实得 ${warn}）——文字要换 -text 令牌，仅图标保留`);
    assert.ok(succ <= succMax, `${rel}：text-[var(--success)] 应 ≤${succMax}（实得 ${succ}）——同上`);
    assert.ok(src.includes(mustHave), `${rel}：应出现 ${mustHave}`);
  }
  // 绑定向导过期分支显式用 warning-text（expired ? warning-text : success-text）
  const wizard = read('../../components/ca-binding-wizard.tsx');
  assert.ok(wizard.includes('text-[var(--warning-text)]'), 'ca-binding-wizard 过期分支应写 text-[var(--warning-text)]');
  // 个人中心主页：横幅三角图标（warning）与 Landmark 图标（success）保留色调，文字早在 136s 已改 #895700
  const profile = read('../../app/(main)/profile/page.tsx');
  assert.equal((profile.match(/text-\[var\(--warning\)\]/g) ?? []).length, 1, 'profile 主页 text-[var(--warning)] 应只剩横幅三角图标 1 处');
  assert.equal((profile.match(/text-\[var\(--success\)\]/g) ?? []).length, 1, 'profile 主页 text-[var(--success)] 应只剩 Landmark 图标 1 处');
});

/* ═══ 136v 二批（评审必改 2）：custom property 间接取色的漏网 ═══
 * 变更申请状态胶囊（.cr-pill）经 --st、证照健康结论（.qual-health-message）经 --c 拿到的
 * 仍是浅令牌（12px/700 与 14px/800 文字，2.20–3.01:1）——字面扫描拦不住间接取色。
 * 修法： feeder 加 text 字段（-text 令牌）另走 --st-text/--ct；--st/--c 留给 rail/底色/图标。
 * REJECTED/expired 的 danger 族按 136s 裁定仍范围外（红色语义待统一另票）。 */
test('136v二批：.cr-pill 文字经 --st-text 取深色（rail/底色/箭头仍走 --st）', () => {
  assert.equal(colorOf(profileCss, '.cr-pill'), 'var(--st-text, var(--st, #94a3b8))', '.cr-pill 文字色应优先 --st-text（浅令牌 2.20:1 的漏网口）');
  // rail（背景条）与 diff 箭头（图标口径）维持 --st
  const rail = /\.cr-rail\s*\{[^}]*\}/.exec(profileCss)?.[0];
  assert.ok(rail && /background\s*:\s*var\(--st\)/.test(rail), '.cr-rail 背景仍走 --st');
  assert.equal(colorOf(profileCss, '.cr-diff-ar'), 'var(--st)', '.cr-diff-ar（装饰箭头，图标口径）维持 --st');
});

test('136v二批：两页 RECORD_STATUS 映射都带 text 字段（-text 令牌）', () => {
  const files = ['../../app/(main)/profile/page.tsx', '../../app/(main)/change-records/page.tsx'];
  for (const rel of files) {
    const src = read(rel);
    // profile 页叫 RECORD_STATUS、change-records 页叫 STATUS（同源映射，两名字都认；
    // 词边界防误捕同文件更早的 STATUS_TEXT 之类前缀同名的常量）
    const block = /const\s+(?:RECORD_)?STATUS(?![\w$])[^=]*=\s*\{([\s\S]*?)\n\};?/.exec(src)?.[1];
    assert.ok(block, `${rel} 里找不到 RECORD_STATUS/STATUS 映射——若挪了位置，改这份用例的读取`);
    assert.ok(/PENDING:[^}]*text:\s*"var\(--warning-text\)"/.test(block), `${rel} PENDING 应带 text: "var(--warning-text)"`);
    assert.ok(/APPROVED:[^}]*text:\s*"var\(--success-text\)"/.test(block), `${rel} APPROVED 应带 text: "var(--success-text)"`);
  }
});

test('136v二批：.qual-health-message 文字经 --ct 取深色（环弧 stroke 仍走原色）', () => {
  assert.equal(colorOf(profileCss, '.qual-health-message'), 'var(--ct, var(--c, var(--muted-foreground)))', '.qual-health-message 文字色应优先 --ct（结论句 14px/800，success 3.01/warning 2.44:1）');
  const quals = read('../../components/profile/qualifications.tsx');
  const tone = /export function qualHealthTone[\s\S]*?\n\}/.exec(quals)?.[0];
  assert.ok(tone, 'qualifications.tsx 里找不到 qualHealthTone');
  assert.ok(/var\(--warning-text\)/.test(tone), 'qualHealthTone 即将过期分支应带 var(--warning-text) 文字色');
  assert.ok(/var\(--success-text\)/.test(tone), 'qualHealthTone 良好分支应带 var(--success-text) 文字色');
  assert.ok(/"--ct":\s*qTone\.text/.test(quals), 'qual-health-message 挂载处应传 "--ct": qTone.text');
});

/* 136v四批（三批终审建议②）：守卫正则抽成模块级常量——守卫与自证用同一份，防两份拷贝静默漂移。
 * 值段排除 { ：选择器段（.foo:hover { … / a:hover { … / ::placeholder）里的冒号后跟的是
 * 「伪类 { 声明」而非纯值，含 { 即判非声明，元素选择器伪类也不误报（三批终审建议③）。 */
const TEXT_TOKEN_DECL_RE = /(?<![\w.#:>\-])([a-zA-Z-]+)\s*:\s*([^;}{]*var\(--(?:success|warning)-text\)[^;}{]*)/g;
const scanMisuse = (css: string): string[] => {
  const misused: string[] = [];
  for (const m of css.matchAll(TEXT_TOKEN_DECL_RE)) {
    const prop = m[1];
    if (prop === 'color' || prop.startsWith('--')) continue; // color: 与自定义属性定义（如 --st-text）豁免
    misused.push(`${prop}: ${m[2].trim()}`);
  }
  return misused;
};

test('136v二批：-text 令牌只许出现在 color: 声明里（防拿深文字值当底色/描边用）', () => {
  assert.deepEqual(scanMisuse(profileCss), [], `profile.css 里 -text 令牌出现在非 color 声明（${scanMisuse(profileCss).join('；')}）——深文字值是给文字的，底色/描边照旧用原令牌`);
});

/* ═══ 136v 三批（二批复审必改 2）：第三条间接路 kpi-tone 与挂载传参锁 ═══ */
test('136v三批：证书页 KPI 值经 --kpi-tone 取深色（本机连接/绑定状态两处）', () => {
  const ukey = read('../../app/(main)/profile/ukey/page.tsx');
  // 本机连接（success 直挂）与绑定状态（tone success|warning 模板串）都要 -text 后缀——
  // globals.css .kpi-card__value { color: var(--kpi-tone, …) } 是 24px/800 文字，浅令牌 2.55–3.15:1
  assert.ok(ukey.includes('"--kpi-tone": "var(--success-text)"'), '本机连接 KPI 应挂 var(--success-text)');
  assert.ok(ukey.includes('`var(--${bindingCard.tone}-text)`'), '绑定状态 KPI 应挂 var(--${tone}-text)——tone 只有 success/warning 两值，均有 -text 对');
  assert.equal(/"--kpi-tone": "var\(--(?:success|warning)\)"/.test(ukey), false, '证书页 KPI 不得再直挂浅令牌');
});

test('136v三批：cr-card 挂载处必须传 --st-text（映射写了不传＝经 CSS 回退静默退浅）', () => {
  const profile = read('../../app/(main)/profile/page.tsx');
  const changeRecords = read('../../app/(main)/change-records/page.tsx');
  assert.ok(profile.includes('"--st-text": stMeta.text'), 'profile 页 cr-card 挂载应传 "--st-text": stMeta.text（与 qual 路径的 "--ct" 同款锁）');
  assert.ok(changeRecords.includes('"--st-text": s?.text || "var(--muted-foreground)"'), 'change-records 页 cr-card 挂载应传 "--st-text"（fallback muted）');
});

test('136v三批：-text 只许 color: 守卫不误伤伪类选择器（.foo:hover 形态的冒号来自选择器）', () => {
  // 用合成样本自证守卫正则（与守卫同一份 TEXT_TOKEN_DECL_RE——三批终审建议②防漂移）
  const sample = '.foo:hover { color: var(--success-text); } .bar { background: var(--success-text); }';
  assert.deepEqual(scanMisuse(sample), ['background: var(--success-text)'], '伪类选择器里的 color: 不应被捕成 prop=foo；background 仍要被抓');
});

/* ═══ 136v 四批（三批终审）：QUAL_TYPE_TOKENS 字面同值第四路＋守卫正则回归钉 ═══ */
test('136v四批：QUAL_TYPE_TOKENS 两弱色（与 --warning/--success 逐字节同值）带 text 深色字段', () => {
  const quals = read('../../components/profile/qualifications.tsx');
  const block = /const QUAL_TYPE_TOKENS[^=]*=\s*\{([\s\S]*?)\n\};/.exec(quals)?.[1];
  assert.ok(block, 'qualifications.tsx 里找不到 QUAL_TYPE_TOKENS');
  assert.ok(/安全生产许可证:[^}]*text:\s*"var\(--warning-text\)"/.test(block), '安全生产许可证（value=oklch(0.72 0.15 72)，白底 2.55:1）应带 text: "var(--warning-text)"');
  assert.ok(/质量管理体系认证:[^}]*text:\s*"var\(--success-text\)"/.test(block), '质量管理体系认证（value=oklch(0.64 0.15 152)，白底 3.15:1）应带 text: "var(--success-text)"');
  // 达标类（brand 6.12 / brand-deep 8.66 / water 5.43）与 danger 族（136s 范围外）不 text 化——锁总量防扩散
  const textFields = (block.match(/text:\s*"/g) ?? []).length;
  assert.equal(textFields, 2, `text 字段应恰 2 处（实得 ${textFields}）——达标类不必、danger/中性兜底按裁定范围外`);
});

test('136v四批：资质类型名文字经 --ct 取深色（dot 图标/进度条底色仍走 --c 原值）', () => {
  assert.equal(colorOf(profileCss, '.qual-type-label'), 'var(--ct, var(--c, var(--muted-foreground)))', '.qual-type-label（12px/700 类型名）应优先 --ct');
  assert.equal(colorOf(profileCss, '.qc-t'), 'var(--ct, var(--c))', '.qc-t（11px/700 类型名·紧凑卡）应优先 --ct');
  const quals = read('../../components/profile/qualifications.tsx');
  // 两个含类型名文字的挂载块（qual-card-head-left / qc-hl）都传 --ct；两处 timeline-fill（纯背景）不传。
  // 只按计数锁——四批终审：曾用「旧形态字符串 || 计数」析取，旧形态析取项恰在删 --ct 的变异下变真，变异存活
  assert.equal((quals.match(/"--ct": meta\.text/g) ?? []).length, 2, '--ct 传参应恰 2 处（qual-card-head-left 与 qc-hl；删任一处即红）');
  assert.ok(quals.includes('"--c": meta.value, "--ct": meta.text'), '挂载写法应为 { "--c": meta.value, "--ct": meta.text }');
});

test('136v四批：守卫正则钉住——元素选择器伪类（a:hover）也不误报、值含 { 的选择器段不误报', () => {
  const sample = 'a:hover { color: var(--success-text); } .foo:hover .bar { color: var(--warning-text) } input::placeholder { color: var(--success-text) } .baz { border-color: var(--success-text) }';
  const flagged = scanMisuse(sample).map((s) => s.split(':')[0]);
  assert.deepEqual(flagged, ['border-color'], 'a:hover/嵌套选择器/::placeholder 的 color: 不误报；border-color（有意拦）仍被抓');
});

/* ═══ 136w（2026-12-14 用户裁定 A＋拆类）：大厅分组标题窄带加深与 .meta 撞名拆除 ═══ */
test('136w：分组标题行字色加深到 #5d6e87（4.83:1）——仍弱于法定行标签 #5a6d8a 4.99', () => {
  assert.equal(colorOf(openingCss, '.hall-desc .hall-desc__group th'), '#5d6e87', '「其他唱标字段」分组标题（11px 小字）应加深到窄带值 #5d6e87（原 #8a97ab 2.75:1）');
  // 法定行标签不动（4.99 达标）——分组标题须仍弱于它（层级：字色＋11px＋居中＋浅底多线索）
  assert.equal(colorOf(openingCss, '.hall-desc th'), '#5a6d8a', '法定行标签维持 #5a6d8a（4.99，分组标题 4.83 仍弱于它）');
});

test('136w：大厅标题栏容器拆类 hall-card__meta——不再吃到聊天面板 .meta 的 11px/fg-2/margin', () => {
  const hall = read('../../app/(main)/my-bids/[projectId]/opening-hall/page.tsx');
  assert.equal((hall.match(/className="meta"/g) ?? []).length, 0, '大厅页不应再用裸 .meta 容器（被 bid-components.css 聊天面板同名规则压上 11px 字号）');
  assert.ok(hall.includes('className="hall-card__meta"'), '标题栏容器应改用 hall-card__meta');
  const rule = /\.hall-card__meta\s*\{[^}]*\}/.exec(openingCss)?.[0];
  assert.ok(rule, 'opening.css 应有 .hall-card__meta 规则');
  assert.ok(/display:\s*flex/.test(rule) && /gap:\s*10px/.test(rule), '拆出的规则保留原布局声明（flex/gap 10px，零视觉变化）');
  // 聊天面板自己的 .meta 不动（136s 已锁 fg-2）
  assert.equal(colorOf(bidComponentsCss, '.meta'), 'var(--fg-2)');
});

/* ═══ 136z（2026-12-14）：门户其余令牌取色文字渐进迁移（裁定 A 后续正路） ═══ */
const bidsCss = read('../../styles/pages/bids.css');
const dashboardCss = read('../../styles/pages/dashboard.css');
const ukeyCss = read('../../styles/pages/ukey.css');

test('136z：bids.css 文字换 -text 令牌（金额/日期 chip、延期备注与标签；preflight 图标按口径保留）', () => {
  const locks: Array<[string, string, string]> = [
    [bidsCss, '.cc-meta-chip--money .cc-meta-label', 'var(--success-text)'],
    [bidsCss, '.cc-meta-chip--money .cc-meta-value', 'var(--success-text)'],
    [bidsCss, '.cc-meta-chip--date .cc-meta-label', 'var(--warning-text)'],
    [bidsCss, '.cc-meta-note', 'var(--warning-text)'],
    [bidsCss, '.open-delayed-tag', 'var(--warning-text)'],
  ];
  for (const [css, sel, want] of locks) {
    assert.equal(colorOf(css, sel), want, `bids.css 的 ${sel} 文字色应是 ${want}（浅令牌白底 2.55–3.15:1）`);
  }
  // 图标井按口径保留色调（底色 color-mix 也不动）
  assert.equal(colorOf(bidsCss, '.preflight-icon.green'), 'var(--success)', '.preflight-icon.green 是图标（口径：图标保留色调）');
  assert.equal(colorOf(bidsCss, '.preflight-icon.orange'), 'var(--warning)', '.preflight-icon.orange 同上');
});

test('136z：dashboard.css 文字换 -text 令牌（hero 警示/任务空态/截止警示/满额统计/达成胶囊）', () => {
  const locks: Array<[string, string]> = [
    ['.db-hero-hint.warn', 'var(--warning-text)'],
    ['.db-task-empty', 'var(--success-text)'],
    ['.db-list-dl.warning', 'var(--warning-text)'],
    ['.db-comp-bar-row.is-full .db-comp-bar-stat', 'var(--success-text)'],
  ];
  for (const [sel, want] of locks) {
    assert.equal(colorOf(dashboardCss, sel), want, `dashboard.css 的 ${sel} 文字色应是 ${want}`);
  }
  // :192 达成胶囊（组合选择器含换行）按片段锁
  assert.ok(/font-size:\s*12px;\s*font-weight:\s*700;\s*color:\s*var\(--success-text\)/.test(dashboardCss), '达成胶囊文字（12px/700）应取 var(--success-text)');
});

test('136z：ukey.css 死规则 .ca-summary.is-ok 已删（全门户零引用）', () => {
  assert.equal(ukeyCss.includes('.ca-summary'), false, '.ca-summary.is-ok 无任何 tsx 引用（136v 评审核证）——死规则应删除');
});

/* ═══ 136y（2026-12-14 裁定修）：灰域兜底加深＋健康环弧 stroke 达标 ═══ */
test('136y：中性兜底 value 深到 fg-2 同值（34 类词表仅 7 类专色，其余类型名 12px/700 文字 3.94→6.82）', () => {
  const quals = read('../../components/profile/qualifications.tsx');
  const fallback = /QUAL_TYPE_TOKENS\[t\]\s*\|\|\s*\{([^}]*)\}/.exec(quals)?.[1];
  assert.ok(fallback, 'qualTypeMeta 兜底对象找不到（若改写法，改这份用例的读取）');
  assert.ok(/value:\s*"oklch\(0\.47 0\.025 258\)"/.test(fallback), '兜底 value 应为 oklch(0.47 0.025 258)（fg-2 本体，白底 6.82:1——原 0.6 0.02 258 只有 3.94 且压过 CSS 自己的 muted-foreground 兜底）');
  // 灰仍是灰：色度保持 0.025 家族（不是换成彩色）
  assert.ok(!/value:\s*"var\(--(?:success|warning)-text\)"/.test(fallback), '兜底保持灰色系，不得换成彩色令牌');
});

test('136y：健康环弧 stroke 用深色档（warning 态 2.55 < 非文字 3:1 → 达标；--c 原色链不动）', () => {
  const quals = read('../../components/profile/qualifications.tsx');
  assert.ok(/stroke=\{qTone\.text \?\? qTone\.color\}/.test(quals), '环弧 stroke 应取 qTone.text ?? qTone.color——text 三态 danger 4.03/warning-text 7.27/success-text 7.04（白底）全过非文字 3:1');
  // --c 挂载保持原色（环弧底的其它 --c 消费端不动）
  assert.ok(quals.includes('"--c": qTone.color, "--ct": qTone.text'), '.qual-health-message 挂载仍传原色 --c 与深色 --ct');
});
