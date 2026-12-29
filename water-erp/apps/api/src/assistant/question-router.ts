/**
 * 问题分型（2026-12-29 spec：水叮当回答管线五层约束——L0）。
 * 词典快路径：零 LLM、确定、可单测；返回 null=词典无法定型，由服务层走
 * LLM 慢路径（单轮分类，失败落 general）。
 * 冲突规则：operation 优先于 data（「怎么/几个」共现=操作问——操作类答文
 * 常含步骤数，不能被 data 词典抢走）；其余按特异性 writing > concept > data > chat。
 */
export type QuestionType =
  | 'data'
  | 'operation'
  | 'concept'
  | 'writing'
  | 'chat'
  | 'general';

const DICT: Array<{ type: Exclude<QuestionType, 'general'>; words: string[] }> = [
  {
    type: 'operation',
    words: [
      '怎么', '如何', '在哪', '哪里', '操作', '步骤', '办理', '流程',
      '怎么弄', '怎么用', '如何处理', '怎么操作', '怎么做',
    ],
  },
  {
    type: 'data',
    words: [
      '多少', '几个', '几条', '几份', '几家', '数量', '统计', '总数', '排名', '排行',
      '趋势', '分布', '占比', '清单', '名单', '目前有', '现在有', '有哪些',
    ],
  },
  { type: 'concept', words: ['什么是', '为什么', '含义', '区别', '是指', '什么意思'] },
  { type: 'writing', words: ['帮我写', '帮我起草', '起草', '模板', '拟一', '生成一份', '写一份'] },
  { type: 'chat', words: ['你好', '您好', '谢谢', '在吗', '早上好', '下午好'] },
];

/** 词典快路径分型；null=边缘问题（交 LLM 慢路径）。空串/undefined 不炸。 */
export function classifyByDict(question: string): QuestionType | null {
  const q = question ?? '';
  const hits = DICT.filter((d) => d.words.some((w) => q.includes(w))).map((d) => d.type);
  if (hits.length === 0) return null;
  if (hits.includes('operation')) return 'operation'; // 冲突规则：操作问优先
  const order: Array<Exclude<QuestionType, 'general'>> = ['writing', 'concept', 'data', 'chat'];
  return order.find((t) => hits.includes(t)) ?? null;
}
