/**
 * 瓷片下拉（components/neu-select.tsx）认 <option disabled>——接线由读源码守着。
 *
 * 行为本身在 neu-select-options.test.ts 里按行为测：选项怎么收集、点了一项怎么响应，都是
 * lib/neu-select-options.ts 里的纯函数。组件带着点击才开的弹层，跑不了行为测试，这里守三件事：
 * 组件用的是那份纯函数、面板里每个选项按钮都带禁用标记且禁用项不进 Tab 序、禁用项文字置灰。
 *
 * 这份用例三个门户（开评标管理端、专家门户、供应商门户）各一份：文件头与引入那几行各门户写各的
 * （原生 --test 的两个门户引入要带 .ts 扩展），从下面标出的起点到文件末尾逐字相同，由最后一条用例守着。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
// @ts-expect-error Node 原生 --test 的 ESM 解析需要显式 .ts 扩展；tsc（bundler 分辨）不接受——压此行（须单行 import：指令只作用于下一行）
import { stripComments } from './helpers/strip-comments.ts';

// —— 以下三份逐字相同 ——
const SRC = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
/** 本门户 src 下，组件与选项模块的位置 */
const COMPONENT = 'components/neu-select.tsx';
const OPTIONS_MODULE = 'lib/neu-select-options.ts';
/** 这份用例自己的位置 */
const SELF = 'lib/__tests__/neu-select.test.ts';
const SELF_HEAD = '// —— 以下三份逐字相同 ——';
/** 组件逐字相同的三个门户（工作台那份是另一套实现：NeuSelect 包着 SearchSelect，接线在那边的用例里守） */
const COMPONENT_PORTALS = ['bid-portal', 'expert-portal', 'supplier-portal-next'];
/** 选项模块逐字相同的四个门户（工作台那份也用它） */
const OPTIONS_PORTALS = [...COMPONENT_PORTALS, 'web'];

const code = stripComments(readFileSync(resolve(SRC, COMPONENT), 'utf8'));

/** 面板里每种选项按钮那一段源码：从 role="option" 到这个按钮的结束标签 */
function optionButtons(sourceText: string): string[] {
  return sourceText.split('role="option"').slice(1).map((rest) => rest.slice(0, rest.indexOf('</button>')));
}

test('选项与「点了怎么响应」取自共用的纯函数，组件里不留第二份', () => {
  assert.match(code, /import \{ collectOptions, optionClick \} from "@\/lib\/neu-select-options";/);
  assert.doesNotMatch(code, /function (collectOptions|textOf)\(/);
});

test('面板里每种选项按钮都带禁用标记；禁用项不进 Tab 序', () => {
  const buttons = optionButtons(code);
  assert.equal(buttons.length, 2, '当前项与其它项各一种按钮');
  for (const [i, button] of buttons.entries()) {
    assert.match(button, /aria-disabled=\{o\.disabled \|\| undefined\}/, `第 ${i + 1} 种按钮要带 aria-disabled`);
    assert.match(button, /tabIndex=\{o\.disabled \? -1 : 0\}/, `第 ${i + 1} 种按钮的 tabIndex 要随禁用走`);
  }
});

test('回调只有一条路：先问 optionClick，再按它的结果收起面板、回传值', () => {
  assert.equal(code.split('onChange?.(').length - 1, 1, '组件里只应有一处回调');
  assert.match(code, /const act = optionClick\(o, isCurrent\);/);
  assert.match(
    code,
    /if \(act\.close\) setOpen\(false\);\s*if \(act\.value !== undefined\) onChange\?\.\(\{ target: \{ value: act\.value \} \}\);/,
  );
});

test('禁用项文字置灰、光标是不可用；其它项里禁用的不带悬停底色；没禁用的项不置灰', () => {
  const ternaries = [...code.matchAll(/o\.disabled\s*\?\s*"([^"]*)"\s*:\s*"([^"]*)"/g)];
  assert.equal(ternaries.length, 2, '当前项与其它项各一处按禁用切换的类名');
  for (const [i, [, disabled, enabled]] of ternaries.entries()) {
    assert.match(disabled, /(^|\s)cursor-not-allowed(\s|$)/, `第 ${i + 1} 处：禁用的项光标是不可用`);
    assert.match(disabled, /(^|\s)text-\[color:var\(--muted-foreground\)\](\s|$)/, `第 ${i + 1} 处：禁用的项文字置灰`);
    assert.doesNotMatch(disabled, /text-\[var\(--accent\)\]/, `第 ${i + 1} 处：置灰的项不能再带品牌蓝`);
    assert.doesNotMatch(enabled, /muted-foreground/, `第 ${i + 1} 处：没禁用的项不置灰`);
  }
  // 其它项那一支：没禁用时才有悬停底色，禁用的就不带
  const other = ternaries.find(([, , enabled]) => enabled.includes('hover:bg-'));
  assert.ok(other, '其它项那一支没禁用时有悬停底色');
  assert.doesNotMatch(other[1], /hover:/, '禁用的其它项不带悬停底色');
});

test('触发框上的字：没有当前项，或当前这一项是禁用的占位项 → 按占位显示、字置灰；选了没禁用的项才是正文色', () => {
  assert.match(code, /const isPlaceholder = !current \|\| current\.disabled;/);
  assert.match(
    code,
    /\$\{isPlaceholder \? "text-\[color:var\(--muted-foreground\)\]" : "text-\[color:var\(--foreground\)\]"\}/,
    '触发框上那行字的颜色要跟着 isPlaceholder 走',
  );
});

/** 几份副本逐字相同的断言：不一样时把少数那份与多数那一组摆在一起比，报出来的带全文差异 */
function assertIdentical(portals: string[], contentOf: (portal: string) => string, what: string, howToFix: string) {
  const groups = new Map<string, string[]>();
  for (const portal of portals) {
    const content = contentOf(portal);
    groups.set(content, [...(groups.get(content) ?? []), portal]);
  }
  const members = [...groups.values()];
  if (members.length <= 1) return;
  // 多数那一组当基准：只有一份不一样时，报的就是它
  const majority = members.find((group) => group.length > 1) ?? members[0];
  const minority = members.find((group) => group !== majority);
  if (!minority) return;
  assert.equal(
    contentOf(minority[0]),
    contentOf(majority[0]),
    `${what} 的副本不一致：[${minority.join('、')}] 与 [${majority.join('、')}] 不同——${howToFix}`,
  );
}

test('组件三份、选项模块四份逐字相同；有门户新增或删掉副本要先登记到上面的清单', () => {
  const appsDir = resolve(SRC, '../..');
  const discover = (rel: string) => readdirSync(appsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(appsDir, entry.name, 'src', rel)))
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(
    discover(COMPONENT),
    COMPONENT_PORTALS,
    '有门户新增或删掉了 components/neu-select.tsx：同步更新上面的门户清单，副本要与另外两份逐字相同',
  );
  assert.deepEqual(
    discover(OPTIONS_MODULE),
    OPTIONS_PORTALS,
    '有门户新增或删掉了 lib/neu-select-options.ts：同步更新上面的门户清单，副本要与其余几份逐字相同',
  );
  const copyOf = (rel: string) => (portal: string) => readFileSync(join(appsDir, portal, 'src', rel), 'utf8');
  assertIdentical(COMPONENT_PORTALS, copyOf(COMPONENT), 'components/neu-select.tsx', '三个门户各一份、逐字相同，改一处须同步其余两份');
  assertIdentical(OPTIONS_PORTALS, copyOf(OPTIONS_MODULE), 'lib/neu-select-options.ts', '四个门户各一份、逐字相同，改一处须同步其余三份');
});

test('这份用例三个门户各一份：从标出的起点到文件末尾逐字相同（守三份相同的用例，自己不能先分叉）', () => {
  const tailOf = (portal: string) => {
    const text = readFileSync(resolve(SRC, '../../', portal, 'src', SELF), 'utf8');
    // 起点那一行只许出现一次、并且在行首：标记行被删掉以后，同样的字样还剩常量定义里那一处（不在行首）
    const hits = text.split(`\n${SELF_HEAD}`).length - 1;
    assert.equal(hits, 1, `${portal} 的 ${SELF} 里起点那一行应恰好出现一次（行首）`);
    return text.slice(text.indexOf(`\n${SELF_HEAD}`) + 1);
  };
  assertIdentical(COMPONENT_PORTALS, tailOf, SELF, '这一段三个门户逐字相同，改一处须同步其余两份');
});
