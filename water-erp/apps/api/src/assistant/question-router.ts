/**
 * 问题分型（2026-12-29 spec：水叮当回答管线五层约束——L0）。
 * 词典快路径：零 LLM、确定、可单测；返回 null=词典无法定型，由服务层走
 * LLM 慢路径（单轮分类，失败落 general）。
 * 冲突规则：operation 优先于 data（「怎么/几个」共现=操作问——操作类答文
 * 常含步骤数，不能被 data 词典抢走）；其余按特异性 concept > writing > data > chat
 * （终审 M3：spec「concept>writing>chat」；「什么是模板」是概念问不是写作问）。
 */
export type QuestionType =
  | 'data'
  | 'operation'
  | 'concept'
  | 'writing'
  | 'chat'
  | 'general';

const DICT: Array<{ type: Exclude<QuestionType, 'data' | 'general'>; words: string[] }> = [
  {
    type: 'operation',
    words: [
      '怎么', '如何', '在哪', '哪里', '操作', '步骤', '办理', '流程',
      '怎么弄', '怎么用', '如何处理', '怎么操作', '怎么做',
    ],
  },
  { type: 'concept', words: ['什么是', '为什么', '含义', '区别', '是指', '什么意思'] },
  { type: 'writing', words: ['帮我写', '帮我起草', '起草', '模板', '拟一', '生成一份', '写一份'] },
  { type: 'chat', words: ['你好', '您好', '谢谢', '在吗', '早上好', '下午好'] },
];

/** data 词典词——单独出现不算数据问，须与下面的业务实体名词共现（终审 I1） */
const DATA_WORDS = [
  '多少', '几个', '几条', '几份', '几家', '数量', '统计', '总数', '排名', '排行',
  '趋势', '分布', '占比', '清单', '名单', '目前有', '现在有', '有哪些',
];

/**
 * 业务实体名词（终审 I1）：data 词典词只有与之共现才是数据问——「延期多少天算自动放弃」
 * 这类参数/规则问没有业务实体，命中 data 会被 L2 宽判灌概览兜底（12-29 事故复活路径）。
 * 不收「平台/系统」这类泛词：它们在任何问题里都可能出现，判不了是不是在问数据。
 */
const ENTITY_NOUNS = [
  '项目', '供应商', '专家', '公告', '合同', '标书', '通知', '公司', '用户', '计划', '轮次', '账户',
  '中标', '投标', '采购单', '台账', '采购', '开标', '评标', '保证金', '资质', '业绩',
  '成交', '节资', '金额', '预算', '评分', '文件', '日志', '知识库',
];

/**
 * 参数问形态（终审 I1）：「多少/几 + 时间单位」问的是规则参数（投标截止比开标早多少分钟、
 * 公示期多少天），不是系统数据——即便句中带业务实体也不按 data 定型，交 LLM 慢路径。
 */
const PARAM_QUESTION_RE = /(多少|几)(个|多|几)?\s*(天|分钟|小时|工作日|日)/;

/** 词典快路径分型；null=边缘问题（交 LLM 慢路径）。空串/undefined 不炸。 */
export function classifyByDict(question: string): QuestionType | null {
  const q = question ?? '';
  const hits: Array<Exclude<QuestionType, 'general'>> = DICT.filter((d) => d.words.some((w) => q.includes(w))).map((d) => d.type);
  if (DATA_WORDS.some((w) => q.includes(w)) && ENTITY_NOUNS.some((n) => q.includes(n)) && !PARAM_QUESTION_RE.test(q)) {
    hits.push('data');
  }
  if (hits.length === 0) return null;
  if (hits.includes('operation')) return 'operation'; // 冲突规则：操作问优先
  const order: Array<Exclude<QuestionType, 'general'>> = ['concept', 'writing', 'data', 'chat'];
  return order.find((t) => hits.includes(t)) ?? null;
}
