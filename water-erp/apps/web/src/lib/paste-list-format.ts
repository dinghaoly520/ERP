/* ── 粘贴文本序号列表整理（2026-12-02 用户需求） ──
 * 公告编写的多行字段粘贴外部文本（Word/PDF/网页复制）时，序号项常连排在一行
 * 或带缩进，发布后逐项不成行。此纯函数识别「成串」的序号标记（1. / 1、/ 1)
 * / （1） / 一、 / （一） / ① …），在未换行的标记前补换行、去行首缩进，使
 * 各项顶格成行；只作用于传入的粘贴文本本身，不触碰输入框已有内容。
 *
 * 防误伤闸（不满足一律原样返回）：
 *  - 标记须成串：同形态 ≥2 个且按出现顺序递增（next = prev+1，允许子列表
 *    从 1 重新起算）——孤立的「1.」不足以证明是列表；
 *  - 前邻字符三档（PDF 直粘常把行尾标点吞掉，序号直接贴着前项文末，故留
 *    「仅可续链」档）：
 *      通过   行首/空白/收尾类标点（；，。：）等）——可为链首；
 *      仅续链 前邻是汉字（「…资格2.具有…」直粘形态）——只准接在已起链的
 *             期望值上，不得开链/重起，防「附件1.正文」「统一、规范」开链；
 *      拒绝   前邻数字/字母/顿号——「SWHI-01.」「附件1、2、3」类内联编号
 *             与枚举永不参与；
 *      括号形态（（1）/（一））与圆圈序号（①…）形态唯一、无小数日期混淆
 *      面，前邻汉字仍可为链首；
 *  - 「1.」后紧跟数字视为小数（1.5 万元 / 3.1 条款 / 2026.12.1），不参与识别。
 */

import type { ClipboardEvent } from 'react';

type MarkerType = 'arabicDot' | 'arabicDun' | 'arabicParen' | 'circle' | 'cnDun' | 'cnParen';

interface Marker {
  idx: number;
  value: number;
  type: MarkerType;
  /** （1）/（一）整括号包裹形态（区别于 1) 尾括号形态） */
  wrapped: boolean;
}

interface Candidate extends Marker {
  mode: GuardMode;
}

const CN_DIGIT: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** 中文数字（一~九十九）转数值，非法返回 null */
function cnValue(s: string): number | null {
  if (s.length === 1 && CN_DIGIT[s] != null) return CN_DIGIT[s];
  const m = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/.exec(s);
  if (m) return (m[1] ? CN_DIGIT[m[1]] : 1) * 10 + (m[2] ? CN_DIGIT[m[2]] : 0);
  return null;
}

/** 注意：带括号形态须排在裸尾括号前（alternation 同位先到先得） */
const MARKER_RE = new RegExp(
  [
    '[（(]\\d{1,2}[)）]',
    '[（(][一二三四五六七八九十]{1,3}[)）]',
    '\\d{1,2}[.．](?!\\d)',
    '\\d{1,2}、',
    '\\d{1,2}[)）]',
    '[①-⑮]',
    '[一二三四五六七八九十]{1,3}、',
  ].join('|'),
  'g',
);

const CIRCLE_BASE = '①'.codePointAt(0) as number;

function classifyMarker(mt: string): { type: MarkerType; value: number; wrapped: boolean } | null {
  const wrappedMatch = /^[（(](.+)[)）]$/.exec(mt);
  if (wrappedMatch) {
    const inner = wrappedMatch[1];
    if (/^\d{1,2}$/.test(inner)) return { type: 'arabicParen', value: Number(inner), wrapped: true };
    const cv = cnValue(inner);
    return cv == null ? null : { type: 'cnParen', value: cv, wrapped: true };
  }
  if (mt.length === 1 && mt.charCodeAt(0) >= CIRCLE_BASE && mt.charCodeAt(0) <= CIRCLE_BASE + 14) {
    return { type: 'circle', value: mt.charCodeAt(0) - CIRCLE_BASE + 1, wrapped: false };
  }
  if (/[.．]$/.test(mt)) return { type: 'arabicDot', value: Number(mt.slice(0, -1)), wrapped: false };
  if (/[)）]$/.test(mt)) return { type: 'arabicParen', value: Number(mt.slice(0, -1)), wrapped: false };
  if (/、$/.test(mt)) {
    const head = mt.slice(0, -1);
    if (/^\d{1,2}$/.test(head)) return { type: 'arabicDun', value: Number(head), wrapped: false };
    const cv = cnValue(head);
    if (cv != null) return { type: 'cnDun', value: cv, wrapped: false };
  }
  return null;
}

/** 链首可用的前邻字符（行首/空白另判；顿号故意不在内——「附件1、2、3」内联枚举） */
const PRE_ALLOWED = new Set([...'；;，,。．！!？?）)】」』》>”’…：:']);

const H_SPACE = /[ \t　]/;

/** idx 处往前只有横空白即为行首（含文本起点） */
function atLineStart(text: string, idx: number): boolean {
  let j = idx - 1;
  while (j >= 0 && H_SPACE.test(text[j])) j--;
  return j < 0 || text[j] === '\n';
}

type GuardMode = 'pass' | 'cjk' | 'fail';

function guardMode(prev: string, mk: { type: MarkerType; wrapped: boolean }): GuardMode {
  if (/\s/.test(prev) || PRE_ALLOWED.has(prev)) return 'pass';
  if (/[\dA-Za-z]/.test(prev) || prev === '、') return 'fail';
  if (mk.wrapped || mk.type === 'circle') return 'pass';
  if (/[一-鿿]/.test(prev)) return 'cjk';
  return 'fail';
}

export function normalizePastedListText(raw: string): string {
  const text = raw.replace(/\r\n?/g, '\n');
  const all: Candidate[] = [];
  MARKER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MARKER_RE.exec(text)) !== null) {
    const parsed = classifyMarker(m[0]);
    if (!parsed) continue;
    const mode = m.index === 0 || parsed.type === 'circle'
      ? 'pass'
      : guardMode(text[m.index - 1], parsed);
    if (mode === 'fail') continue;
    all.push({ idx: m.index, value: parsed.value, type: parsed.type, wrapped: parsed.wrapped, mode });
  }

  // 成串判定：同形态按出现顺序须递增（子列表允许从 1 重起），≥2 个才可信；
  // 「仅续链」档（前邻汉字）不得开链/重起，只准接在期望值上
  const breakBefore = new Set<number>();
  const byType = new Map<MarkerType, Candidate[]>();
  for (const mk of all) {
    const list = byType.get(mk.type);
    if (list) list.push(mk);
    else byType.set(mk.type, [mk]);
  }
  for (const list of byType.values()) {
    let expected: number | null = null;
    const accepted: Marker[] = [];
    for (const mk of list) {
      if (mk.mode === 'cjk') {
        if (expected === null || mk.value !== expected) continue;
      } else if (expected !== null && mk.value !== expected && mk.value !== 1) {
        continue;
      }
      accepted.push(mk);
      expected = mk.value + 1;
    }
    if (accepted.length >= 2) for (const mk of accepted) breakBefore.add(mk.idx);
  }
  if (breakBefore.size === 0) return text;

  const marks = all.filter((mk) => breakBefore.has(mk.idx)).sort((a, b) => a.idx - b.idx);
  let out = '';
  let pos = 0;
  for (const mk of marks) {
    // 已在行首的标记只去缩进（顶格），不重复补换行
    out += text.slice(pos, mk.idx).replace(/[ \t　]+$/, '');
    if (!atLineStart(text, mk.idx)) out += '\n';
    pos = mk.idx;
  }
  out += text.slice(pos);
  return out;
}

/**
 * textarea 粘贴统一入口：整理剪贴板纯文本后插入。整理无变化时不拦截（走原生
 * 粘贴）；execCommand 插入走输入事件、保留 Ctrl+Z 撤销栈，不可用时退回受控
 * 值拼接（经 onInsert 回传完整新值）。
 */
export function handleListFormatPaste(
  e: ClipboardEvent<HTMLTextAreaElement>,
  onInsert: (nextValue: string) => void,
): void {
  const pasted = e.clipboardData?.getData('text/plain') ?? '';
  if (!pasted) return;
  const normalized = normalizePastedListText(pasted);
  if (normalized === pasted) return;
  e.preventDefault();
  const el = e.currentTarget;
  if (!document.execCommand('insertText', false, normalized)) {
    const { selectionStart, selectionEnd } = el;
    onInsert(el.value.slice(0, selectionStart) + normalized + el.value.slice(selectionEnd));
  }
}
