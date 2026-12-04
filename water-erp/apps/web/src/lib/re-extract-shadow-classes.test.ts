import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { stripComments } from './__tests__/helpers/strip-comments';

// 开标确认面板「补抽专家」弹窗（components/projects/bid-confirm/re-extract-modal.tsx）里有两块带底色、带阴影的表面：
// 席位原专家与历轮候选的内凹盒、本轮候选的凸起卡。它们的底色与阴影写在 globals.css 的两个类里，弹窗里不写内联样式
// （cgzxui 红牌 H4：内联阴影。2026-12-04 之前这四处都写在元素上，红牌闸因此不过——票 136o）。
//
// 红牌闸只守「弹窗里不再出现内联阴影」。这里守另一头：样式表里的类还在、还带底色与阴影，弹窗里的 className 也还在用——
// 任何一头改名或删掉，另一头跟着红；不然弹窗那一块悄悄变成没有底色、没有阴影的平块，谁来都看不出来。
// 阴影的具体数值不在这里锁（那是样式表自己的事）。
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

/** 样式表顶层一条规则：行首就是选择器（不在任何 @layer / @media 里），到第一个右花括号为止；没有返回 null */
function topLevelRule(selector: string): string | null {
  const m = new RegExp(`\\n${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{`).exec(css);
  if (m === null) return null;
  const end = css.indexOf('}', m.index);
  return end < 0 ? null : css.slice(m.index, end);
}

/** 一条声明的值：属性名前面是行首或分号或空白（不是别的属性名的尾巴）；没有这条声明返回 null */
function declarationValue(rule: string, property: string): string | null {
  const m = new RegExp(`(?:^|[;\\s])${property}\\s*:\\s*([^;]*)`).exec(rule);
  return m === null ? null : m[1].trim();
}

/** 类名作为一个完整的词出现（前后不是连字符、字母、数字） */
const classToken = (name: string) => new RegExp(`(^|[^A-Za-z0-9_-])${name}(?![A-Za-z0-9_-])`);

/** 源码里全部 className 属性的值——双引号、单引号、花括号里的表达式三种写法。写在别处的不算「用」：
 *  行尾注释里提一句（去注释去不掉行尾的）、存进一个变量没有接到 className 上，都不算 */
function classNameValues(source: string): string[] {
  return [...source.matchAll(/\bclassName\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([^}]*)\})/g)]
    .map((m) => m[1] ?? m[2] ?? m[3] ?? '');
}

/** 源码里第一个命中的行号（从 1 数）；没有命中返回 null */
function lineOfHit(source: string, re: RegExp): number | null {
  const at = source.search(re);
  return at < 0 ? null : source.slice(0, at).split('\n').length;
}

test('补抽专家弹窗：样式表顶层有这两个类的规则，各自带底色与阴影', () => {
  for (const { name, label } of CLASSES) {
    const rule = topLevelRule(`.${name}`);
    assert.ok(rule, `globals.css 顶层应有「.${name} {」这一条规则（${label}）`);
    const background = declarationValue(rule, 'background');
    assert.ok(background !== null && background.startsWith('oklch('), `.${name} 应有底色`);
    const shadow = declarationValue(rule, 'box-shadow');
    assert.ok(
      shadow !== null && shadow.includes('oklch(') && !/rgba?\(|#/.test(shadow),
      `.${name} 应有阴影，颜色用 oklch`,
    );
  }
});

test('补抽专家弹窗：弹窗的 className 里用的是这两个类，不再写内联阴影', () => {
  const values = classNameValues(modal);
  // 这个弹窗的 className 不止这两处——一处都取不到，说明取法对这个文件失效了，下面两条就成了空转
  assert.ok(values.length >= 4, `应能从弹窗源码里取到 className 属性，实际取到 ${values.length} 处`);
  for (const { name, label } of CLASSES) {
    assert.ok(values.some((v) => classToken(name).test(v)), `弹窗里应有 className 带「${name}」这一类名的元素（${label}）`);
  }
  // 两种写法都算：对象的键 boxShadow，与带引号的 'box-shadow'
  const inlineShadow = lineOfHit(modal, /(?:\bboxShadow\s*:|'box-shadow'\s*:)/);
  assert.equal(inlineShadow, null, `弹窗第 ${inlineShadow ?? '-'} 行不应写内联阴影（cgzxui 红牌）——底色与阴影写进 globals.css 的类`);
});
