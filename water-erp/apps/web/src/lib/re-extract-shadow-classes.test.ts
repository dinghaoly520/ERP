import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { stripComments } from './__tests__/helpers/strip-comments';

// 开标确认面板「补抽专家」弹窗（components/projects/bid-confirm/re-extract-modal.tsx）里有两块带底色、带阴影的表面：
// 席位原专家与历轮候选的内凹盒、本轮候选的凸起卡。它们的底色与阴影写在 globals.css 的两个类里，弹窗里不写内联阴影
// （cgzxui 红牌 H4：内联阴影。2026-12-04 之前这四处都写在元素上，红牌闸因此不过——票 136o）。
//
// 红牌闸只守「弹窗里不再出现内联阴影」。这里守另一头：样式表顶层有这两个类的规则、带底色与阴影，弹窗的 className 也还在用——
// 任何一头改名或删掉，另一头跟着红；不然弹窗那一块悄悄变成没有底色、没有阴影的平块，谁来都看不出来。
// 不在这里管的：阴影的具体数值；弹窗里另外两处内联底色（一处随公司变色、一处淡红底，不在这张票里）；
// 别的选择器（带 :hover、带父级前缀的）后来盖掉这两个类的底色或阴影。
// 组件没有 DOM 测试环境；渲染出来是不是和收编之前一样，另走浏览器走查。

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
/** 样式表，去掉注释——注释里留着的老写法不算数 */
const css = stripComments(read('../app/globals.css'));
/** 弹窗源码，去掉注释——被注释掉的那一段不算在用；行数不变，报出来的行号和原文件对得上 */
const modal = stripComments(read('../components/projects/bid-confirm/re-extract-modal.tsx'));

/** 两个类与各自管的那一块 */
const CLASSES = [
  { name: 'bc-reextract-carved', label: '席位原专家与历轮候选的内凹盒' },
  { name: 'bc-reextract-candidate', label: '本轮候选的凸起卡' },
];

/**
 * 样式表顶层（花括号深度为 0）的全部规则：每条给选择器列表与花括号里的正文。
 * 按花括号深度找，不看缩进——这份样式表里 @media 块内的选择器就有不缩进的写法，看缩进会把块里的规则当成顶层。
 * at 规则（@media、@layer、@supports、@font-face…）整块连同里面的规则都不算顶层。引号里的花括号与分号不计。
 */
function topLevelRules(source: string): Array<{ selectors: string[]; body: string }> {
  const rules: Array<{ selectors: string[]; body: string }> = [];
  let depth = 0;
  let preludeStart = 0;
  let bodyStart = 0;
  let atRule = false;
  let quote: string | null = null;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quote !== null) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{') {
      if (depth === 0) {
        atRule = source.slice(preludeStart, i).trim().startsWith('@');
        bodyStart = i + 1;
      }
      depth++;
    } else if (ch === '}') {
      if (depth === 0) continue; // 多出来的右花括号：当作没看见
      depth--;
      if (depth === 0) {
        if (!atRule) {
          const selectors = source.slice(preludeStart, bodyStart - 1).split(',').map((s) => s.trim()).filter(Boolean);
          rules.push({ selectors, body: source.slice(bodyStart, i) });
        }
        preludeStart = i + 1;
        atRule = false;
      }
    } else if (ch === ';' && depth === 0) {
      preludeStart = i + 1; // 顶层的 @import …; 之类
    }
  }
  return rules;
}

/** 规则正文里它自己的声明：嵌套块（&:hover {…} 之类）连同它前面的选择器一起去掉——那些是别的状态下的 */
function ownDeclarations(body: string): string {
  let out = '';
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (depth > 0) {
      // 嵌套块里面：只数花括号
      if (quote !== null) {
        if (ch === '\\') i++;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
      }
      continue;
    }
    if (quote !== null) {
      out += ch;
      if (ch === '\\') out += body[++i] ?? '';
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
    } else if (ch === '{') {
      depth++;
      out = out.slice(0, out.lastIndexOf(';') + 1); // 块前面那段是嵌套规则的选择器，不是声明
    } else {
      out += ch;
    }
  }
  return out;
}

/** 一条声明的值：属性名前面是开头或分号或空白（不是别的属性名的尾巴）；没有这条声明返回 null */
function declarationValue(declarations: string, property: string): string | null {
  const m = new RegExp(`(?:^|[;\\s])${property}\\s*:\\s*([^;]*)`).exec(declarations);
  return m === null ? null : m[1]!.trim();
}

/** 类名作为一个完整的词出现（前后不是连字符、字母、数字） */
const classToken = (name: string) => new RegExp(`(^|[^A-Za-z0-9_-])${name}(?![A-Za-z0-9_-])`);

/** 从 openAt（指向一个左花括号）起找到与它配对的右花括号的位置；找不到返回 -1。引号（含模板串）里的花括号不计 */
function matchingBrace(source: string, openAt: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openAt; i < source.length; i++) {
    const ch = source[i];
    if (quote !== null) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * 源码里全部 className 属性的值——双引号、单引号、花括号里的表达式（模板串、cn() 都取到配对的右花括号为止）。
 * 写在别处的不算「用」：行尾注释里提一句（去注释去不掉行尾的）、存进一个变量没有接到 className 上，都不算。
 */
function classNameValues(source: string): string[] {
  const values: string[] = [];
  for (const m of source.matchAll(/\bclassName\s*=\s*/g)) {
    const at = (m.index ?? 0) + m[0].length;
    const ch = source[at];
    if (ch === '"' || ch === "'") {
      const end = source.indexOf(ch, at + 1);
      values.push(source.slice(at + 1, end < 0 ? undefined : end));
    } else if (ch === '{') {
      const end = matchingBrace(source, at);
      values.push(source.slice(at + 1, end < 0 ? undefined : end));
    }
  }
  return values;
}

/** 内联阴影的写法都算：键 boxShadow（带不带引号、是不是计算键、是不是简写 { boxShadow }）、带引号的 'box-shadow'、赋值 */
const INLINE_SHADOW = /(?:\bboxShadow\s*[:=]|["']box(?:-shadow|Shadow)["']\s*\]?\s*:|\{\s*boxShadow\s*\})/;

/** 源码里第一个命中的行号（从 1 数）；没有命中返回 null */
function lineOfHit(source: string, re: RegExp): number | null {
  const at = source.search(re);
  return at < 0 ? null : source.slice(0, at).split('\n').length;
}

test('找样式表顶层规则：按花括号深度找、不看缩进；@media / @layer 里的不算；嵌套块里的声明不算自己的；选择器列表拆开', () => {
  const sample = [
    '@import url("a.css");',
    '.top { color: red; }',
    '@media (max-width: 1px) {',
    '.inside-media { background: oklch(1 0 0); }',
    '}',
    '@layer components {',
    '.inside-layer, .also-inside { color: blue; }',
    '}',
    '.a,',
    '.b {',
    '  background: oklch(0.5 0 0);',
    '  &:hover { background: oklch(0 0 0); box-shadow: none; }',
    '  box-shadow: 0 0 0 oklch(1 0 0);',
    '}',
    '.quoted{content:"{;}";background-color:oklch(0.1 0 0)}',
  ].join('\n');
  const rules = topLevelRules(sample);
  assert.deepEqual(rules.map((r) => r.selectors), [['.top'], ['.a', '.b'], ['.quoted']]);
  const ab = ownDeclarations(rules[1]!.body);
  assert.equal(ab.includes('&:hover'), false, '嵌套块不算是它自己的声明');
  assert.equal(declarationValue(ab, 'background(?:-color)?'), 'oklch(0.5 0 0)');
  assert.equal(declarationValue(ab, 'box-shadow'), '0 0 0 oklch(1 0 0)');
  const quoted = ownDeclarations(rules[2]!.body);
  assert.equal(declarationValue(quoted, 'background(?:-color)?'), 'oklch(0.1 0 0)');
  assert.equal(declarationValue('color: red;', 'background(?:-color)?'), null);
  assert.equal(declarationValue('x-background: red;', 'background(?:-color)?'), null, '别的属性名的尾巴不算');
});

test('取 className 的值：双引号、单引号、花括号里的表达式（模板串、cn()、分行写）都取得全；内联阴影的几种写法都认得', () => {
  const src = [
    '<a className="x y" />',
    "<b className='z' />",
    '<c className={`p ${cond} q`} />',
    "<d className={cn('r', ok && 's')} />",
    '<e',
    '  className',
    '  =',
    '  "t"',
    '/>',
    '<f data-x="u" />',
    "<g className={cond ? { a: 1 } : 'w'} />",
  ].join('\n');
  assert.deepEqual(classNameValues(src), [
    'x y',
    'z',
    '`p ${cond} q`',
    "cn('r', ok && 's')",
    't',
    "cond ? { a: 1 } : 'w'",
  ]);
  const shadowLine = (s: string) => lineOfHit(s, INLINE_SHADOW);
  assert.equal(shadowLine("style={{ boxShadow: 'x' }}"), 1);
  assert.equal(shadowLine("style={{ boxShadow\n  : 'x' }}"), 1);
  assert.equal(shadowLine('style={{ "box-shadow": \'x\' }}'), 1);
  assert.equal(shadowLine("style={{ 'box-shadow': 'x' }}"), 1);
  assert.equal(shadowLine("style={{ ['box-shadow']: 'x' }}"), 1);
  assert.equal(shadowLine('style={{ ["boxShadow"]: \'x\' }}'), 1);
  assert.equal(shadowLine('style={{ boxShadow }}'), 1);
  assert.equal(shadowLine('const boxShadow = { x: 1 };'), 1);
  assert.equal(shadowLine("style={{ background: 'x', color: 'y' }}"), null);
  assert.equal(shadowLine('<div className="shadow-lg" />'), null);
  // 类名要作为完整的词出现：前后多一个连字符、字母的，是别的类名
  const carved = classToken('bc-reextract-carved');
  assert.equal(carved.test('bc-reextract-carved flex'), true);
  assert.equal(carved.test('flex bc-reextract-carved'), true);
  assert.equal(carved.test('bc-reextract-carved-x'), false);
  assert.equal(carved.test('abc-reextract-carved'), false);
  assert.equal(carved.test('xbc-reextract-carved'), false);
});

test('补抽专家弹窗：样式表顶层有这两个类的规则，各自带底色与阴影', () => {
  const rules = topLevelRules(css);
  for (const { name, label } of CLASSES) {
    const mine = rules.filter((r) => r.selectors.includes(`.${name}`));
    assert.equal(mine.length, 1, `globals.css 顶层应有且只有一条规则的选择器里有「.${name}」（${label}）——实际 ${mine.length} 条`);
    const declarations = ownDeclarations(mine[0]!.body);
    const background = declarationValue(declarations, 'background(?:-color)?');
    assert.ok(background !== null && background.startsWith('oklch('), `.${name} 应有底色`);
    const shadow = declarationValue(declarations, 'box-shadow');
    assert.ok(
      shadow !== null && shadow.includes('oklch(') && !/rgba?\(|#/.test(shadow),
      `.${name} 应有阴影，颜色用 oklch`,
    );
  }
});

test('补抽专家弹窗：弹窗的 className 里用的是这两个类，不再写内联阴影', () => {
  const values = classNameValues(modal);
  // 这个弹窗的 className 不止这几处——一处都取不到，说明取法对这个文件失效了，下面两条就成了空转
  assert.ok(values.length >= 4, `应能从弹窗源码里取到 className 属性，实际取到 ${values.length} 处`);
  for (const { name, label } of CLASSES) {
    assert.ok(values.some((v) => classToken(name).test(v)), `弹窗里应有 className 带「${name}」这一类名的元素（${label}）`);
  }
  const inlineShadow = lineOfHit(modal, INLINE_SHADOW);
  assert.equal(inlineShadow, null, `弹窗第 ${inlineShadow ?? '-'} 行不应写内联阴影（cgzxui 红牌）——底色与阴影写进 globals.css 的类`);
});
