/**
 * 投标页面标签与提示条小字的对比度（本地票 136i）：标签 `.b-tag` 四个色调的文字色沿用一组浅色
 * （灰约 2.8:1、橙约 2.0:1、绿约 2.1:1、红约 2.6:1，要求 4.5:1）——详情页回执卡的「未签署」
 * 「重验签未通过（存档与签名不符）」这种整句标签读不清；提交页「检测到本地草稿」提示条里的小字
 * 显式用了弱化的辅助文字色，绿色底上只有 3.66:1。
 *
 * 改法：标签的文字统一用常规文字色（底色、边框仍按色调区分）；那一句小字去掉弱化色、继承提示条的
 * 常规文字色。页面带路由和接口，跑不了行为测试——用「读源码」守着：
 *  - 样式表按规则看：给标签设文字颜色的只有基础类那一条，四个色调的变体不再设文字颜色；
 *  - 页面上标签都带着某个色调的变体类（不带的话没有底色和边框，文字落在白底上——常规文字色在白底上也够）；
 *  - 提交页那一句小字不再带弱化色。
 * 样式表的规矩按 136h 那份用例里写的来（注释写在哪儿都是注释、只认顶层规则、同名属性后者覆盖），
 * 这里不另写解析器：只用到「按选择器取规则体」这一步，用正则按规则切，注释先经共用的去注释去掉。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { stripComments } from '../../lib/__tests__/helpers/strip-comments';

const css = readFileSync(new URL('../../styles/pages/bids.css', import.meta.url), 'utf8');
const submitSrc = readFileSync(new URL('../../app/(main)/bids/[id]/submit/page.tsx', import.meta.url), 'utf8');

const TAG_TONES = ['info', 'warning', 'success', 'danger'] as const;

/** 顶层规则：选择器 → 规则体。条件块（@media 等）里的规则不算——条件不成立时它不生效；样式表里现在也没有给标签写的条件规则 */
function topLevelRules(text: string): Array<[string, string]> {
  // 共用的去注释是按 TypeScript 的规矩写的：样式表里紧跟在数字后面的注释它不当注释。这里只按规则切，
  // 去不掉的注释留在规则体里，不影响「有没有给标签设颜色」的判断
  const stripped = stripComments(text);
  // 先把条件块整块去掉（只认一层嵌套：条件块里再套条件块的现在没有）
  const top = stripped.replace(/@[a-z-]+[^{};]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '');
  return [...top.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m): [string, string] => [m[1].trim(), m[2]]);
}

/** 给 .b-tag 设文字颜色的规则：选择器 → 值（同名属性后者覆盖） */
function tagColorRules(): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [selector, body] of topLevelRules(css)) {
    for (const part of selector.split(',')) {
      if (part.trim() !== '.b-tag' && !part.trim().startsWith('.b-tag--')) continue;
      const m = body.match(/(?:^|[;\s])(-webkit-)?(text-fill-)?color\s*:\s*([^;]+);?/i);
      if (m) out.push([part.trim(), m[3].trim()]);
    }
  }
  return out;
}

test('样式：标签的文字颜色只在基础类上设，用常规文字色', () => {
  assert.deepEqual(tagColorRules(), [['.b-tag', 'var(--foreground)']], '给标签设文字颜色的只有基础类那一条');
});

test('样式：四个色调的变体不再设文字颜色（底色、边框照旧按色调区分）', () => {
  const bodies = Object.fromEntries(topLevelRules(css));
  for (const tone of TAG_TONES) {
    const body = bodies[`.b-tag--${tone}`];
    assert.ok(body, `${tone} 的变体规则还在`);
    assert.match(body, /background\s*:/, `${tone} 的底色还在——色调靠底色区分`);
    assert.match(body, /border-color\s*:/, `${tone} 的边框色还在`);
  }
});

test('页面：标签都带着色调的变体类（没有光秃秃的 b-tag）', () => {
  // 门户里用到标签的源码文件；新增用标签的文件时在这里加一行
  const files = [
    'app/(main)/bids/[id]/submit/page.tsx',
    'app/(main)/bids/[id]/page.tsx',
    'app/(main)/bids/[id]/clarifications/page.tsx',
    'app/(main)/my-bids/page.tsx',
    'components/tender-clarification-card.tsx',
  ];
  for (const file of files) {
    const src = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
    // 写着 b-tag 的 className：字面类名，或者模板串里三元选出来的。两种都得在同一个 className 里带着 b-tag--（字面的，或者三元里选出来的）
    const classNames = [...src.matchAll(/className=("b-tag[^"]*"|\{`b-tag[^`]*`\})/g)].map((m) => m[1]);
    assert.ok(classNames.length > 0, `${file} 里有标签`);
    for (const value of classNames) {
      assert.match(value, /b-tag--/, `${file} 的标签 ${value} 带色调的变体类`);
    }
  }
});

/** 门户里所有用到标签的源码文件（按 class 名全门户找，防止新增的用标签的文件漏在上面那份清单里） */
function filesUsingTags(): string[] {
  const root = new URL('../../', import.meta.url);
  const out: string[] = [];
  const walk = (dir: URL, rel: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '__tests__' || /\.test\.tsx?$/.test(entry.name)) continue;
      const next = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(new URL(`${entry.name}/`, dir), next);
      else if (/\.(tsx|ts)$/.test(entry.name) && readFileSync(new URL(entry.name, dir), 'utf8').includes('b-tag')) out.push(next.replace(/^\//, ''));
    }
  };
  walk(root, '');
  return out.sort();
}

test('清单没有漏：全门户用到标签的源码文件都在上面那份清单里', () => {
  assert.deepEqual(filesUsingTags(), [
    'app/(main)/bids/[id]/clarifications/page.tsx',
    'app/(main)/bids/[id]/page.tsx',
    'app/(main)/bids/[id]/submit/page.tsx',
    'app/(main)/my-bids/page.tsx',
    'components/tender-clarification-card.tsx',
  ]);
});

test('提交页：草稿恢复提示里的小字不再带弱化色，继承提示条的常规文字色', () => {
  assert.ok(
    submitSrc.includes('<span className="text-xs">草稿仅含报价等文字信息，标书文件需重新选择</span>'),
    '那一句小字只留字号，不带弱化的辅助色',
  );
});
