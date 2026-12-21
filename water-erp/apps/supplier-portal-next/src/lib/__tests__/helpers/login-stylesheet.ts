/**
 * 登录页样式表的读法（登录页那几个读源码用例共用）：把 globals.css 拆成一条条规则，带上它在哪几段条件查询里。
 * 读之前先去注释（共用的那一份）——注释里写到的选择器不算规则。
 */
import { readFileSync } from 'node:fs';
import { stripComments } from './strip-comments';

export interface Rule {
  /** 选择器，空白压成一个空格 */
  selector: string;
  /** 选择器按逗号拆开的各项 */
  selectors: string[];
  /** 花括号里的正文 */
  body: string;
  /** 所在的条件查询，从外到内（各自是 @media 那一行、空白压成一个空格）；不在条件查询里是空数组 */
  media: string[];
  /** 在样式表里的位置，用来比先后 */
  at: number;
}

/** 从 from 起找第一个落在 chars 里的字符；引号里的内容不算。 */
function scanTo(text: string, from: number, chars: string): number {
  let i = from;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      for (i += 1; i < text.length && text[i] !== ch; i += 1) if (text[i] === '\\') i += 1;
      i += 1;
    } else if (chars.includes(ch)) return i;
    else i += 1;
  }
  return i;
}

const squish = (text: string) => text.replace(/\s+/g, ' ').trim();

/** 读 from 起一段样式表的内容，直到和它配对的收尾花括号之后；读到的规则放进 out。回下一个起点。 */
function parseBlock(css: string, from: number, media: string[], out: Rule[]): number {
  let i = from;
  while (i < css.length) {
    const mark = scanTo(css, i, '{};');
    const head = squish(css.slice(i, mark));
    if (mark >= css.length) return mark;
    if (css[mark] === '}') return mark + 1;
    if (css[mark] === ';') { i = mark + 1; continue; }
    if (head.startsWith('@')) {
      // 带花括号的 @ 规则（@media、@keyframes、@layer…）里面还有规则；只有 @media 决定「在什么条件下生效」
      i = parseBlock(css, mark + 1, head.startsWith('@media') ? [...media, head] : media, out);
    } else {
      const end = scanTo(css, mark + 1, '}');
      out.push({ selector: head, selectors: head.split(',').map((item) => item.trim()), body: css.slice(mark + 1, end), media, at: i });
      i = end + 1;
    }
  }
  return i;
}

export function parseRules(css: string): Rule[] {
  const out: Rule[] = [];
  parseBlock(css, 0, [], out);
  return out;
}

/** 登录页所在的样式表，去过注释（注释占的行保留，行号不变）。 */
export const stylesheet = stripComments(readFileSync(new URL('../../../app/globals.css', import.meta.url), 'utf8'));

/** 这本样式表里的全部规则，按先后顺序。 */
export const stylesheetRules = parseRules(stylesheet);

/** 某个选择器的全部规则，按先后顺序。media 是它所在的条件查询（从外到内）；不给就是不带条件的规则。 */
export function rulesFor(selector: string, media: string[] = []): Rule[] {
  return stylesheetRules.filter(
    (rule) => rule.selectors.includes(selector) && rule.media.length === media.length && rule.media.every((m, k) => m === media[k]),
  );
}

/** 规则里某条声明的值；这条规则没写返回 undefined。 */
export function declaration(rule: Rule, name: string): string | undefined {
  return new RegExp(`(?:^|[;\\s])${name}\\s*:\\s*([^;]+?)\\s*(?:;|$)`).exec(rule.body)?.[1];
}

/** 同一个选择器几条规则叠起来的最终值：后写的赢。 */
export function effective(rules: Rule[], name: string): string | undefined {
  let value: string | undefined;
  for (const rule of rules) value = declaration(rule, name) ?? value;
  return value;
}
