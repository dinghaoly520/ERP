/**
 * 出口硬闸校验（2026-12-29 spec：水叮当回答管线五层约束——L3）。
 * 纯字符串运算、零 LLM 成本；违例处置（清洗重写/剔句/去引号）由服务层编排。
 *
 * 数字溯源：答文数字（阿拉伯、含小数；中文数字「三家」类不查——2026-11-25
 * 教训：法定门槛词会误杀）须 ∈ 语料数值集。语料由调用方拼装（＝喂给模型的一切真实资料）：
 *   工具结果序列化 ∪ RAG 检索块 ∪ SYSTEM_KNOWLEDGE 骨架 ∪ 历史消息（多轮卡片记忆摘要）
 *   ∪ 用户问题。
 * 引号溯源：「」内 ≥2 字词元（菜单/按钮/页面名）须在同一份语料文本中出现。
 */
const NUM_RE = /\d+(?:\.\d+)?/g;
const QUOTE_RE = /「([^」]{2,})」/g;

/** 尾零/精度归一：510.0→510；百分号只是文本，数值本身不变（18.1%→18.1）。 */
function normalize(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function numSet(text: string): Set<number> {
  const s = new Set<number>();
  for (const m of text.match(NUM_RE) ?? []) s.add(normalize(parseFloat(m)));
  return s;
}

export interface AnswerViolations {
  /** 含无源数字的句子（整句，供剔句处置） */
  unsourcedNumberSentences: string[];
  /** 无语料命中的「」词元（供去引号处置） */
  ungroundedQuoteTerms: string[];
}

/**
 * 切句：句末标点（。！？）或换行之后切，去首尾空白、滤空句。
 * 数字溯源（本文件）与服务层 L2 严判逐句（assistant.service）共用这一份——
 * 切法只许有一个，两处各写一份会漂移（Task 3 审查 M3）。
 */
export function splitSentences(text: string): string[] {
  return (text ?? '')
    .split(/(?<=[。！？\n])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function verifyAnswer(answer: string, corpus: string): AnswerViolations {
  const corpusNums = numSet(corpus);
  const unsourcedNumberSentences: string[] = [];
  for (const sentence of splitSentences(answer)) {
    const nums = [...sentence.matchAll(NUM_RE)].map((m) => normalize(parseFloat(m[0])));
    if (nums.length > 0 && nums.some((n) => !corpusNums.has(n))) {
      unsourcedNumberSentences.push(sentence);
    }
  }
  const ungroundedQuoteTerms = [...(answer ?? '').matchAll(QUOTE_RE)]
    .map((m) => m[1])
    .filter((term) => !corpus.includes(term));
  return { unsourcedNumberSentences, ungroundedQuoteTerms };
}

/** 确定性兜底处置：剔除违例句（清洗重写后仍无源的数字句）。
 *  同一句重复出现时整句全删——`replace` 只删首次出现会留一份（Task 3 审查 M2）。 */
export function stripSentences(answer: string, sentences: string[]): string {
  let out = answer ?? '';
  for (const raw of sentences) {
    const s = raw.trim();
    if (s) out = out.replaceAll(s, '');
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

/** 确定性兜底处置：无源「」词元去引号（改为普通表述）。 */
export function dequoteTerms(answer: string, terms: string[]): string {
  let out = answer;
  for (const t of terms) out = out.replaceAll(`「${t}」`, t);
  return out;
}
