/**
 * 登录页「CA办理」入口（2026-12-21 用户提出）：「首次使用此平台？」点开后，「正式注册」「临时注册」旁边多一张同款的卡，
 * 新窗口打开四川CA 在线办证入口。三张并排后一张卡只有约 127px 宽——箭头挪到标题那一行的右端，卡的高度不变。
 * 页面本身带路由和接口，跑不了行为测试，用「读源码」守着；读之前先去注释（共用的那一份）。
 * 设计：docs/superpowers/specs/2026-12-21-supplier-login-ca-apply-entry-design.md
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { stripComments } from './helpers/strip-comments';
import { declaration, effective, rulesFor } from './helpers/login-stylesheet';

/** 四川CA 自助网厅的蜀水云采专属首页。`?p=SSYC` 决定专属外观，要原样带着。 */
const APPLY_URL = 'https://bss.scca.com.cn:8092/?p=SSYC#/';

const src = stripComments(readFileSync(new URL('../../app/login/page.tsx', import.meta.url), 'utf8'), { keepLines: false });

function count(text: string, needle: string | RegExp): number {
  if (typeof needle === 'string') return text.split(needle).length - 1;
  return [...text.matchAll(new RegExp(needle.source, 'g'))].length;
}

/** `#lp-register-options` 里面的源码（从它自己的开始标签之后算起）。容器里只有三个入口，没有别的 div，所以后面第一个 `</div>` 就是它自己的收尾。 */
function optionsInner(): string {
  const at = src.indexOf('id="lp-register-options"');
  assert.notEqual(at, -1, '页面上找不到 id="lp-register-options"');
  // 开始标签的收尾 `>` 要在花括号外面找（属性里可能写 hidden={!open}）
  let depth = 0;
  let open = -1;
  for (let i = at; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') depth -= 1;
    else if (src[i] === '>' && depth === 0) {
      open = i;
      break;
    }
  }
  assert.notEqual(open, -1, 'lp-register-options 的开始标签没有收尾');
  const close = src.indexOf('</div>', open);
  assert.notEqual(close, -1, 'lp-register-options 这个容器没有收尾');
  return src.slice(open + 1, close);
}

/** 容器里的入口，各一段源码，按页面上的先后。 */
function entries(): string[] {
  return optionsInner()
    .split(/(?=<Link |<a\s)/)
    .map((piece) => piece.trim())
    .filter(Boolean);
}

/** 第三个入口——「CA办理」。 */
function thirdEntry(): string {
  const all = entries();
  assert.equal(all.length, 3, `容器里应当正好三个入口，实际 ${all.length} 个`);
  return all[2];
}

/** 入口里 <small> 的可见文字：去掉标记、`&nbsp;` 还原成空格。 */
function smallText(entry: string): string {
  const at = entry.indexOf('<small>');
  const end = entry.indexOf('</small>', at);
  assert.ok(0 <= at && at < end, '入口里没有 <small> 说明');
  return entry.slice(at + '<small>'.length, end).replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();
}

/** 某个选择器不带条件的规则；一条都没有就报找不到。 */
function rules(selector: string) {
  const found = rulesFor(selector);
  assert.ok(found.length > 0, `样式表里找不到规则：${selector}`);
  return found;
}

/** 像素值：`12px` → 12；`none` 或没写 → 0。 */
const px = (value: string | undefined) => (value && parseFloat(value)) || 0;

test('登录页：「CA办理」与正式注册、临时注册在同一个容器里、排在最后，是链接、用同一组类名', () => {
  const inner = optionsInner();
  const all = entries();
  assert.equal(all.length, 3, `容器里应当正好三个入口，实际 ${all.length} 个`);
  assert.match(all[0], /^<Link href="\/register" className="lp-register-option">/, '第一个仍是正式注册');
  assert.match(all[1], /^<Link href="\/register-temporary" className="lp-register-option">/, '第二个仍是临时注册');
  const ca = all[2];
  // 原生链接：点了去别的网站，中键、右键复制链接都应当可用；不走本站路由
  assert.match(ca, /^<a\s/, '「CA办理」是链接，不是按钮，也不走本站路由');
  assert.match(ca, /\bclassName="lp-register-option"/, '与前两张用同一组类名');
  assert.ok(!/<button/.test(inner), '这一排里不该有按钮');
});

test('登录页：「CA办理」去四川CA 在线办证入口，新窗口打开、不带本页的引用', () => {
  const ca = thirdEntry();
  // 网址先写在页面里。分支 feat/ca-apply-entry 合回来以后改成引用 SCCA_APPLY_URL（值由那边的用例钉着），两种写法都认
  const href = /\bhref="([^"]+)"|\bhref=\{SCCA_APPLY_URL\}/.exec(ca);
  assert.ok(href, '「CA办理」没有写去哪');
  if (href[1] === undefined) {
    assert.ok(
      /import \{[^}]*\bSCCA_APPLY_URL\b[^}]*\} from '@\/lib\/ca-apply'/.test(src),
      '网址写成 SCCA_APPLY_URL，就要从 lib/ca-apply 引入',
    );
  } else {
    assert.equal(href[1], APPLY_URL, '网址要原样带着专属标记 ?p=SSYC#/');
  }
  assert.match(ca, /\btarget="_blank"/, '新窗口打开，登录页留着');
  const rel = /\brel="([^"]+)"/.exec(ca)?.[1].split(/\s+/) ?? [];
  assert.ok(rel.includes('noopener') && rel.includes('noreferrer'), `rel 里要有 noopener 和 noreferrer，实际「${rel.join(' ')}」`);
});

test('登录页：「CA办理」的标题按用户原话；说明按用户定的原文，不带技术细节，「CA证书」不带空格', () => {
  const ca = thirdEntry();
  assert.equal(/<strong>([^<]*)<\/strong>/.exec(ca)?.[1], 'CA办理', '标题');
  // 说明是用户 2026-12-21 定的原文
  assert.equal(smallText(ca), '办理平台专用四川CA数字证书', '说明');
  // 「四川」包成不断行的整体：68.7px 宽里 10 个字要折两行，不包会断成「办理平台专用四／川CA数字证书」
  assert.match(ca, /<span className="whitespace-nowrap">四川<\/span>/, '「四川」两个字要不断行');
  const desc = smallText(ca);
  // 网址、端口是技术细节，不该出现在给使用者看的句子里
  assert.doesNotMatch(desc, /wss?:\/\/|https?:\/\/|localhost|\b:\d{2,5}\b|端口/i, `说明里带了技术细节：${desc}`);
  // 术语基线：「U盾」「CA证书」不带空格
  assert.doesNotMatch(desc, /CA 证书|U 盾/, `按术语基线不带空格：${desc}`);
  // 读屏只念文字：图标底整个对读屏隐藏（页面的做法，前两张卡同款），右端的箭头自己也带 aria-hidden
  assert.match(ca, /<span className="lp-register-option__icon" aria-hidden="true">/, '图标底要对读屏隐藏');
  assert.match(ca, /<ArrowUpRight[^>]*\baria-hidden="true"/, '箭头要对读屏隐藏');
});

test('登录页：入口那一排三列等宽；卡里只有图标和文字两列，箭头不再单独占一列', () => {
  // 这族规则在样式表里前后有两份，后写的赢；两份要一致，免得有人改了前一份却看不到效果
  const row = rules('.lp-register-options');
  assert.ok(row.length >= 2, '样式表里这一排的规则应当有两份');
  for (const rule of row) assert.equal(declaration(rule, 'grid-template-columns'), 'repeat(3, minmax(0, 1fr))', '三列等宽');
  const tile = rules('.lp-register-option');
  assert.ok(tile.length >= 2, '样式表里卡的规则应当有两份');
  for (const rule of tile) assert.equal(declaration(rule, 'grid-template-columns'), '30px minmax(0, 1fr)', '卡里只有图标和文字两列');
});

test('登录页：箭头在标题那一行的右端、说明占满文字区；三张卡的箭头带同一个类', () => {
  for (const rule of rules('.lp-register-option__copy')) {
    assert.equal(declaration(rule, 'display'), 'grid', '文字区是两列的网格：标题｜箭头');
    assert.equal(declaration(rule, 'grid-template-columns'), 'minmax(0, 1fr) 12px', '文字区两列：标题占剩余宽度，箭头 12px');
  }
  for (const rule of rules('.lp-register-option__arrow')) {
    assert.equal(declaration(rule, 'grid-column'), '2', '箭头在第二列');
    assert.equal(declaration(rule, 'grid-row'), '1', '箭头在第一行——标题那一行');
  }
  for (const rule of rules('.lp-register-option__copy strong')) {
    assert.equal(declaration(rule, 'grid-column'), '1', '标题在第一列');
    assert.equal(declaration(rule, 'grid-row'), '1', '标题在第一行');
  }
  for (const rule of rules('.lp-register-option__copy small')) assert.equal(declaration(rule, 'grid-column'), '1 / -1', '说明占满两列');

  const all = entries();
  assert.equal(all.length, 3, `容器里应当正好三个入口，实际 ${all.length} 个`);
  for (const entry of all) {
    const copy = entry.indexOf('<span className="lp-register-option__copy">');
    const arrow = entry.indexOf('className="lp-register-option__arrow"');
    assert.ok(0 <= copy && copy < arrow, '箭头在文字区里面');
    assert.ok(entry.indexOf('<strong>') < arrow && arrow < entry.indexOf('<small>'), '文字区里的先后：标题、箭头、说明');
  }
  assert.equal(count(src, 'className="lp-register-option__arrow"'), 3, '三张卡各一个带这个类的箭头');
  assert.equal(count(src, /<ArrowRight size=\{12\} className="lp-register-option__arrow" aria-hidden="true" \/>/), 2, '两张注册卡的箭头是「→」');
  assert.equal(count(thirdEntry(), /<ArrowUpRight size=\{12\} className="lp-register-option__arrow" aria-hidden="true" \/>/), 1, '「CA办理」的箭头是「↗」——离开本站、另开窗口');
});

/** 一个字大概多宽（按字号算）：汉字与全角标点一个字宽；大写字母 0.72、小写与数字 0.56、空格 0.28——都往宽里估，留余量。 */
function charEm(ch: string): number {
  if (/\s/.test(ch)) return 0.28;
  if (/[A-Z]/.test(ch)) return 0.72;
  if (/[a-z0-9]/.test(ch)) return 0.56;
  return 1;
}

/** 折行时断不开的一小段：一个汉字，或连着的字母（一个词），或连着的数字（一个数），或一个空格。 */
interface Token {
  text: string;
  width: number;
  space: boolean;
  /** 与前一段断不开（中间是不断行空格 `&nbsp;`） */
  glued: boolean;
}

const isLetter = (kind: string) => kind === 'upper' || kind === 'lower';
const kindOf = (ch: string) => (/[A-Z]/.test(ch) ? 'upper' : /[a-z]/.test(ch) ? 'lower' : /[0-9]/.test(ch) ? 'digit' : /\s/.test(ch) ? 'space' : 'cjk');

function tokenize(text: string, fontSize: number): Token[] {
  const out: Token[] = [];
  const kinds: string[] = [];
  let glueNext = false;
  let pending = 0;
  for (const ch of text.replace(/&nbsp;/g, '\u00a0')) {
    if (ch === '\u00a0') {
      glueNext = true;
      pending += charEm(' ') * fontSize;
      continue;
    }
    const kind = kindOf(ch);
    const last = out[out.length - 1];
    const lastKind = kinds[kinds.length - 1];
    const sameWord = !!last && !glueNext && !last.space && ((isLetter(lastKind) && isLetter(kind)) || (lastKind === 'digit' && kind === 'digit'));
    if (sameWord) {
      last.width += charEm(ch) * fontSize;
      last.text += ch;
    } else out.push({ text: ch, width: charEm(ch) * fontSize + pending, space: kind === 'space', glued: glueNext });
    kinds.push(kind);
    glueNext = false;
    pending = 0;
  }
  return out;
}

/** 按宽度折行，能断的地方断、断不了就往前找上一个断点（同浏览器的做法）：回每一行的字，以及有没有哪一行怎么都放不下。 */
function wrap(tokens: Token[], width: number): { lines: string[]; overflow: boolean } {
  const widthOf = (from: number, to: number) => {
    let sum = 0;
    // 行首、行尾的空格不算宽
    for (let i = from; i < to; i += 1) if (!(tokens[i].space && (i === from || i === to - 1))) sum += tokens[i].width;
    return sum;
  };
  const starts = [0];
  let start = 0;
  let overflow = false;
  for (let i = 1; i <= tokens.length; i += 1) {
    if (widthOf(start, i) <= width + 1e-6) continue;
    // 放到第 i 段放不下：从第 i 段往前找最近的一个断点（断在第 j 段前面）
    let breakAt = -1;
    for (let j = i - 1; j > start; j -= 1) {
      if (!tokens[j].glued) {
        breakAt = j;
        break;
      }
    }
    if (breakAt === -1) {
      overflow = true;
      continue;
    }
    starts.push(breakAt);
    start = breakAt;
  }
  const lines = starts.map((from, k) => tokens.slice(from, starts[k + 1] ?? tokens.length).map((token) => token.text).join('').trim());
  return { lines, overflow };
}

/** 内边距（或外边距）里左右那一边的像素：「上下 左右」「上 左右 下」「上 右 下 左」都取第二个值。 */
const padX = (value: string | undefined) => {
  assert.ok(value && /^\S+\s+\S+/.test(value), `要写成两个值以上（上下 左右）：${value}`);
  return px(value!.split(/\s+/)[1]);
};

test('登录页：折行的算法——断点、不断行空格、行首行尾空格（上面那条用例靠它算）', () => {
  // 7 个字一行：第 8 个字掉到第二行
  assert.deepEqual(wrap(tokenize('长期合作，完成完整资料入库', 9), 68.67), { lines: ['长期合作，完成', '完整资料入库'], overflow: false });
  // 数字和量词之间不断开：往前找断点，在数字前面的空格那里断；行首不带空格
  assert.deepEqual(wrap(tokenize('已获邀请，凭 8&nbsp;位邀请码办理', 9), 68.67), { lines: ['已获邀请，凭', '8位邀请码办理'], overflow: false });
  // 一个词（CA）不断开：放不下就整个掉到下一行
  assert.deepEqual(wrap(tokenize('投标要用，先办CA证书', 9), 68.67), { lines: ['投标要用，先办', 'CA证书'], overflow: false });
  // 放得下就一行
  assert.deepEqual(wrap(tokenize('办理CA证书', 9), 68.67), { lines: ['办理CA证书'], overflow: false });
  // 不加不断行空格时断在「8」和「位」之间——上面那条断在别处，是不断行空格起的作用
  assert.deepEqual(wrap(tokenize('已获邀请，凭 8 位邀请码办理', 9), 68.67), { lines: ['已获邀请，凭 8', '位邀请码办理'], overflow: false });
  // 一行里一个断点都没有、又放不下：算溢出
  assert.deepEqual(wrap(tokenize('甲&nbsp;乙&nbsp;丙&nbsp;丁&nbsp;戊&nbsp;己&nbsp;庚&nbsp;辛', 9), 68.67), { lines: ['甲乙丙丁戊己庚辛'], overflow: true });
});

test('登录页：三张并排后标题放得进一行、说明不超过两行（卡的高度才不变）', () => {
  // 尺寸全从样式表里读
  const cardWidth = px(effective(rules('.lp-card'), 'width'));
  const cardPad = padX(effective(rules('.lp-card'), 'padding'));
  const row = rules('.lp-register-options');
  const columns = /^repeat\((\d+),/.exec(effective(row, 'grid-template-columns') ?? '');
  assert.ok(columns, '这一排要写成 repeat(N, …)');
  const count_ = Number(columns[1]);
  const rowGap = px(effective(row, 'gap'));
  const tile = rules('.lp-register-option');
  const iconTrack = px((effective(tile, 'grid-template-columns') ?? '').split(/\s+/)[0]);
  const tileGap = px(effective(tile, 'gap'));
  const tilePad = padX(effective(tile, 'padding'));
  const tileBorder = px(effective(tile, 'border'));
  const copy = rules('.lp-register-option__copy');
  const arrowTrack = px((effective(copy, 'grid-template-columns') ?? '').split(/\s+/)[1]);
  const copyGap = px(effective(copy, 'column-gap') ?? effective(copy, 'gap'));
  const titleSize = px(effective(rules('.lp-register-option__copy strong'), 'font-size'));
  const descSize = px(effective(rules('.lp-register-option__copy small'), 'font-size'));
  assert.ok(
    [cardWidth, cardPad, count_, iconTrack, tilePad, arrowTrack, copyGap, titleSize, descSize].every((v) => v > 0),
    '样式表里有尺寸读不出来',
  );
  assert.ok([rowGap, tileGap, tileBorder].every((v) => v >= 0), '间距、边框读出来不是数');

  const tileWidth = (cardWidth - cardPad * 2 - rowGap * (count_ - 1)) / count_;
  const copyWidth = tileWidth - tileBorder * 2 - tilePad * 2 - iconTrack - tileGap;
  const titleWidth = copyWidth - arrowTrack - copyGap;

  const all = entries();
  assert.equal(all.length, count_, '入口的个数与这一排的列数对得上');
  for (const entry of all) {
    const title = /<strong>([^<]*)<\/strong>/.exec(entry)?.[1] ?? '';
    const desc = smallText(entry);
    const textWidth = [...title].reduce((sum, ch) => sum + charEm(ch) * titleSize, 0);
    assert.ok(textWidth <= titleWidth, `「${title}」约 ${textWidth.toFixed(1)}px，标题那一行只有 ${titleWidth.toFixed(1)}px——会折成两行`);
    const wrapped = wrap(tokenize(desc, descSize), copyWidth);
    assert.ok(!wrapped.overflow, `「${desc}」有一行怎么都放不进 ${copyWidth.toFixed(1)}px`);
    assert.ok(wrapped.lines.length <= 2, `「${desc}」要 ${wrapped.lines.length} 行——卡会变高`);
  }
});
