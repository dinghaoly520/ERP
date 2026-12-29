# 水叮当回答管线五层约束实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 落地 spec `docs/superpowers/specs/2026-12-29-assistant-pipeline-constraints-design.md` 的五层约束管线：分型路由（词典+LLM 双保险）、按型生成策略、兜底收口、出口硬闸校验（数字+引号溯源）、聚焦呈现（chips 收口）。

**Architecture:** 新增两个纯函数组件（`question-router.ts` 词典快路径 / `answer-verifier.ts` 溯源校验），`assistant.service.ts` 接线（分型→提示词段→兜底判式→出口校验→卡片闸），前端仅 web chips 一处。LLM 慢路径与清洗重写各至多一轮。

**Tech Stack:** NestJS 既有设施；无新依赖、无迁移。

## 计划级修正与强化（对 spec 的两处落地细化）

1. **定型非 data 问命中严判式 → 清洗重写，不再灌概览**（spec L2 原写「才兜底」——若 operation 问被灌真数据，今日病根只是换了真数字复活）。`data`/`general` 型维持 overview 兜底。
2. **数字溯源语料并入 SYSTEM_KNOWLEDGE 骨架文本**（骨架自带「截标比开标早 10 分钟」类事实，答文引骨架数字须可溯源）。

## Global Constraints

- 三端共用管线（:3005/:3008/:3011），改动全在 `apps/api/src/assistant/` + web chips；**其他门户前端零改动**。
- 既有测试不得红：`assistant.service.spec.ts` 现有问题（「什么是流流？」概念、「系统有多少个采购项目」data、「你好」chat）全部走词典快路径，`model.chat` 调用次数断言不受影响。
- 改造遵循 TDD：每组件先写失败用例再实现。
- 提交带路径（并行会话纪律）；完成后 `pnpm verify`。

---

### Task 1: 问题分型器（词典快路径）

**Files:**
- Create: `apps/api/src/assistant/question-router.ts`
- Test: `apps/api/src/assistant/question-router.spec.ts`

**Interfaces:**
- Produces: `export type QuestionType = 'data' | 'operation' | 'concept' | 'writing' | 'chat' | 'general'`; `export function classifyByDict(question: string): QuestionType | null`（null=词典无法定型，进 LLM 慢路径）。

- [ ] **Step 1: 失败用例** `question-router.spec.ts`：

```ts
import { classifyByDict } from './question-router';

describe('classifyByDict 词典分型', () => {
  it.each([
    ['现在系统里有多少个供应商', 'data'],
    ['采购项目数量统计', 'data'],
    ['专家按专业分布情况', 'data'],
    ['近半年成交额趋势', 'data'],
    ['采购经办人怎么发布公告', 'operation'],
    ['在哪里绑定CA U盾', 'operation'],
    ['平板配对的步骤', 'operation'],
    ['谈判采购的流程如何办理', 'operation'],
    ['什么是流标', 'concept'],
    ['询比和竞价的区别', 'concept'],
    ['帮我写一份中标通知', 'writing'],
    ['起草一个邀请函模板', 'writing'],
    ['你好', 'chat'],
    ['谢谢啦', 'chat'],
  ])('%s → %s', (q, expected) => {
    expect(classifyByDict(q)).toBe(expected);
  });

  it('冲突时 operation 优先于 data（怎么+几个）', () => {
    expect(classifyByDict('发布公告要几个步骤怎么操作')).toBe('operation');
  });

  it.each([
    ['介绍一下这个平台'],
    ['今天心情不错'],
    [''], // 空串不炸、归 null
  ])('边缘问题 %s → null（进 LLM 慢路径）', (q) => {
    expect(classifyByDict(q)).toBeNull();
  });
});
```

- [ ] **Step 2: 跑测确认失败**（模块不存在）。

- [ ] **Step 3: 实现** `question-router.ts`：

```ts
/** 问题分型（2026-12-29 spec：水叮当回答管线五层约束——L0）。
 * 词典快路径：零 LLM、确定、可单测；null=无法定型，由服务层走 LLM 慢路径。
 * 冲突规则：operation 优先于 data（「怎么/几个」共现=操作问）；其余按特异性
 * chat < concept < writing 取最特定命中。 */
export type QuestionType = 'data' | 'operation' | 'concept' | 'writing' | 'chat' | 'general';

const DICT: Array<{ type: Exclude<QuestionType, 'general'>; words: string[] }> = [
  {
    type: 'operation',
    words: ['怎么', '如何', '在哪', '哪里', '操作', '步骤', '办理', '流程', '怎么弄', '怎么用', '如何处理', '怎么操作', '怎么做'],
  },
  {
    type: 'data',
    words: ['多少', '几个', '几条', '几份', '几家', '数量', '统计', '总数', '排名', '排行', '趋势', '分布', '占比', '清单', '名单', '目前有', '现在有', '有哪些'],
  },
  { type: 'concept', words: ['什么是', '为什么', '含义', '区别', '是指', '什么意思'] },
  { type: 'writing', words: ['帮我写', '帮我起草', '起草', '模板', '拟一', '生成一份', '写一份'] },
  { type: 'chat', words: ['你好', '您好', '谢谢', '在吗', '早上好', '下午好'] },
];

export function classifyByDict(question: string): QuestionType | null {
  const q = question ?? '';
  const hits = DICT.filter((d) => d.words.some((w) => q.includes(w))).map((d) => d.type);
  if (hits.length === 0) return null;
  if (hits.includes('operation')) return 'operation'; // 冲突规则：操作问优先
  // 其余取最特定：writing > concept > data > chat
  const order: Array<Exclude<QuestionType, 'general'>> = ['writing', 'concept', 'data', 'chat'];
  return order.find((t) => hits.includes(t)) ?? null;
}
```

- [ ] **Step 4: 跑测通过；提交**（`feat(assistant): L0 问题分型器词典快路径`，带两文件路径）。

### Task 2: 出口校验器（数字+引号溯源，纯函数）

**Files:**
- Create: `apps/api/src/assistant/answer-verifier.ts`
- Test: `apps/api/src/assistant/answer-verifier.spec.ts`

**Interfaces:**
- Produces:
  - `verifyAnswer(answer, corpus): { unsourcedNumberSentences: string[]; ungroundedQuoteTerms: string[] }`
  - `stripSentences(answer, sentences): string`（剔除句子，保留其余）
  - `dequoteTerms(answer, terms): string`（「X」→X）

- [ ] **Step 1: 失败用例** `answer-verifier.spec.ts`：

```ts
import { verifyAnswer, stripSentences, dequoteTerms } from './answer-verifier';

const CORPUS = '系统按开标时间前 10 分钟计算投递截止。在库供应商 510.0 个。节资率 18.1%。路径：项目管理 › 「公告制作与发布」 › 下一步。';

describe('verifyAnswer 溯源校验', () => {
  it('答文数字全部有源（含尾零/单位/百分号归一）→ 无违例', () => {
    const r = verifyAnswer('系统按开标时间前10分钟计算截止，在库供应商510个，节资率18.1%。', CORPUS);
    expect(r.unsourcedNumberSentences).toEqual([]);
  });
  it('无源数字 → 含该数字的句子进违例清单', () => {
    const r = verifyAnswer('共办结了999个归档项目。系统按开标时间前10分钟计算。', CORPUS);
    expect(r.unsourcedNumberSentences).toHaveLength(1);
    expect(r.unsourcedNumberSentences[0]).toContain('999');
  });
  it('语料里的 510.0 与答文 510 视为同值', () => {
    const r = verifyAnswer('供应商有510家。', CORPUS);
    expect(r.unsourcedNumberSentences).toEqual([]);
  });
  it('「」词元有源→放过；无源→进清单（≥2字才查）', () => {
    const r = verifyAnswer('点「公告制作与发布」，再点「不存在的神秘菜单」。', CORPUS);
    expect(r.ungroundedQuoteTerms).toEqual(['不存在的神秘菜单']);
  });
});

describe('确定性处置', () => {
  it('stripSentences 剔除违例句保留其余', () => {
    const out = stripSentences('第一句。共999个。第三句！', ['共999个。']);
    expect(out).toBe('第一句。第三句！');
  });
  it('dequoteTerms 去引号', () => {
    expect(dequoteTerms('点「神秘菜单」操作', ['神秘菜单'])).toBe('点神秘菜单操作');
  });
});
```

- [ ] **Step 2: 跑测确认失败。**

- [ ] **Step 3: 实现** `answer-verifier.ts`：

```ts
/** 出口硬闸校验（2026-12-29 spec L3）：纯字符串运算、零 LLM 成本。
 *  数字溯源：答文数字（阿拉伯，含小数/百分号数值化；中文数字「三家」类不查——
 *  2026-11-25 教训）须 ∈ 语料数值集（语料=工具结果∪检索块∪骨架∪问题，由调用方拼装）。
 *  引号溯源：「」内 ≥2 字词元须在语料文本中出现。 */
const NUM_RE = /\d+(?:\.\d+)?/g;
const QUOTE_RE = /「([^」]{2,})」/g;

function numSet(text: string): Set<number> {
  const s = new Set<number>();
  for (const m of text.match(NUM_RE) ?? []) s.add(normalize(parseFloat(m)));
  return s;
}
function normalize(n: number): number {
  return Math.round(n * 1000) / 1000; // 510.0→510、18.1%→18.1（%只是文本，数值不变）
}

export function verifyAnswer(
  answer: string,
  corpus: string,
): { unsourcedNumberSentences: string[]; ungroundedQuoteTerms: string[] } {
  const corpusNums = numSet(corpus);
  const unsourcedNumberSentences: string[] = [];
  for (const sentence of answer.split(/(?<=[。！？\n])/)) {
    const nums = [...sentence.matchAll(NUM_RE)].map((m) => normalize(parseFloat(m[0])));
    if (nums.some((n) => !corpusNums.has(n))) unsourcedNumberSentences.push(sentence.trim());
  }
  const ungroundedQuoteTerms = [...answer.matchAll(QUOTE_RE)]
    .map((m) => m[1])
    .filter((term) => !corpus.includes(term));
  return { unsourcedNumberSentences, ungroundedQuoteTerms };
}

export function stripSentences(answer: string, sentences: string[]): string {
  let out = answer;
  for (const s of sentences) out = out.replace(s, '');
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

export function dequoteTerms(answer: string, terms: string[]): string {
  let out = answer;
  for (const t of terms) out = out.replaceAll(`「${t}」`, t);
  return out;
}
```

- [ ] **Step 4: 跑测通过；提交**（`feat(assistant): L3 出口校验器——数字/引号溯源与确定性处置`）。

### Task 3: 服务接线——L0 分型（含 LLM 慢路径）+ L1 按型策略 + L2 兜底收口

**Files:**
- Modify: `apps/api/src/assistant/assistant.service.ts`
- Test: `apps/api/src/assistant/assistant.service.spec.ts`（增补）

**Interfaces:**
- Consumes: Task 1 `classifyByDict`/`QuestionType`。
- Produces: `private async classifyQuestion(q: string): Promise<QuestionType>`（词典→LLM→general，3s 超时）；`private static strictDataClaim(text): boolean`。

- [ ] **Step 1: 失败用例**（追加到 service spec）：

```ts
describe('L0/L2 分型与兜底收口（2026-12-29 五层约束）', () => {
  it('操作问直答含「系统…10」措辞 → 不再触发概览兜底（今日误杀回归）', async () => {
    prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
    prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
    model.chat.mockResolvedValueOnce({ text: '系统按开标时间前10分钟计算投递截止。先到项目管理里操作。' });

    const result = await service.chat({ message: '采购经办人怎么发布公告' }, { guestKey: 'guest-aaaaaaaa' });

    expect(result.answer).toContain('10分钟');
    expect(result.answer).not.toContain('需要登录'); // 未走匿名兜底分支=未误杀
    expect(model.chat).toHaveBeenCalledTimes(1);
  });

  it('严判式：在库N类断言仍拦（typed 非 data 命中→清洗，不灌概览）', async () => {
    prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
    prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
    model.chat
      .mockResolvedValueOnce({ text: '到项目管理操作。目前在库供应商510个。' })
      .mockResolvedValueOnce({ text: '到项目管理操作即可。' }); // 清洗重写轮

    const result = await service.chat({ message: '采购经办人怎么发布公告' }, { guestKey: 'guest-aaaaaaaa' });

    expect(result.answer).not.toContain('510');
    expect(model.chat).toHaveBeenCalledTimes(2);
  });

  it('词典无法定型 → LLM 慢路径分类（输出枚举），失败落 general', async () => {
    prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
    prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
    model.chat
      .mockResolvedValueOnceOnce?.(); // 占位防误抄——实际写法见下
    model.chat.mockResolvedValueOnce({ text: 'OPERATION' }).mockResolvedValueOnce({ text: '先到项目管理。' });
    await service.chat({ message: '介绍一下这个平台' }, { guestKey: 'guest-aaaaaaaa' });
    expect(model.chat.mock.calls[0][0].some((m: { content: string }) => m.content.includes('介绍一下这个平台'))).toBe(true);
  });
});
```

（第三例去掉占位行，直接两个 `mockResolvedValueOnce`。）

- [ ] **Step 2: 跑测失败。**

- [ ] **Step 3: 实现接线**（要点，全部在 `assistant.service.ts`）：

1. **分型**（chat() 开头、history 组装前）：
```ts
const qType = await this.classifyQuestion(dto.message);
this.logger.log(`问题分型: ${qType}（${dto.message.slice(0, 20)}…）`);
```
```ts
private async classifyQuestion(q: string): Promise<QuestionType> {
  const dict = classifyByDict(q);
  if (dict) return dict;
  try {
    const res = await Promise.race([
      this.model.chat([{ role: 'user', content: `把下面的问题分类，只回以下六个词之一，不要任何其他内容：DATA、OPERATION、CONCEPT、WRITING、CHAT、GENERAL。\n问题：${q}` }], { maxTokens: 16, temperature: 0 }),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('classify-timeout')), 3000)),
    ]);
    const t = (res.text ?? '').trim().toUpperCase();
    const ok = ['DATA', 'OPERATION', 'CONCEPT', 'WRITING', 'CHAT', 'GENERAL'].find((x) => t.includes(x));
    return (ok?.toLowerCase() ?? 'general') as QuestionType;
  } catch {
    return 'general';
  }
}
```
2. **L1 按型策略段**（拼在 fullSystemPrompt 后）：
```ts
const TYPE_POLICY: Record<QuestionType, string> = {
  operation: '\n\n【本轮问题类型：系统操作】只回答所问的操作路径与步骤，不主动补充未问的延伸内容（「另外」「注意事项」类段落一律不写）。步骤、页面、菜单、按钮名只能来自知识库资料或系统骨架；没有覆盖的细节明说「这一步请以系统页面为准」。',
  data: '',
  concept: '\n\n【本轮问题类型：概念/法规】直接简洁作答，禁止调用工具，禁止引用系统数据。',
  writing: '\n\n【本轮问题类型：写作起草】按用户要求起草，禁止调用工具，禁止引用系统数据。',
  chat: '\n\n【本轮问题类型：日常问候】简短自然回应。',
  general: '',
};
const fullSystemPrompt = `${SYSTEM_KNOWLEDGE}${roleContext}\n${TYPE_POLICY[qType]}\n\n【你可以使用的数据工具】…`; // 原工具段照旧拼接
```
3. **L2 兜底收口**：`handleNormalChat`/`handleFallbackWithGlobalOverview` 增加 `qType` 参数；无 TOOL_CALL 分支改为：
```ts
const claimHit = qType === 'data' ? this.looksLikeDataClaim(answer) : AssistantService.strictDataClaim(answer);
if (!claimHit) { /* 原样放行 */ }
if (qType === 'data' || qType === 'general') return this.handleFallbackWithGlobalOverview(...); // 原兜底
return this.cleanUnsourcedClaims(messages, answer); // typed 非 data：清洗重写（Task 4 实现，先返回原文占位亦可分步）
```
```ts
private static strictDataClaim(text: string): boolean {
  return /(共有|总计|合计|已有|多达|仅剩|剩下)\s*\d/.test(text) || /(在库|库内)[^。！？]{0,10}?\d/.test(text);
}
```
4. 匿名+data 兜底文案等既有行为不动。

- [ ] **Step 4: 全量 service spec 通过（含既有 233 行用例——该问是 data 型走宽判，不回归）；提交**（`feat(assistant): L0 分型接入+L1 按型策略+L2 兜底收口`）。

### Task 4: L3 出口校验 + 卡片闸接线

**Files:**
- Modify: `apps/api/src/assistant/assistant.service.ts`
- Test: `apps/api/src/assistant/assistant.service.spec.ts`（增补）

**Interfaces:**
- Consumes: Task 2 `verifyAnswer/stripSentences/dequoteTerms`。

- [ ] **Step 1: 失败用例**：

```ts
describe('L3 出口硬闸（2026-12-29）', () => {
  it('操作问答文无源数字 → 清洗重写一轮', async () => {
    prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
    prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
    model.chat
      .mockResolvedValueOnce({ text: '第一步进入工作台。全系统已办结87个归档。' }) // 87 无源
      .mockResolvedValueOnce({ text: '第一步进入工作台。' });
    const result = await service.chat({ message: '采购经办人怎么发布公告' }, { guestKey: 'guest-aaaaaaaa' });
    expect(result.answer).not.toContain('87');
  });
  it('重写后仍违例 → 确定性剔句输出', async () => {
    prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
    prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
    model.chat.mockResolvedValue({ text: '第一步进入工作台。全系统已办结87个归档。' }); // 两轮都带 87
    const result = await service.chat({ message: '采购经办人怎么发布公告' }, { guestKey: 'guest-aaaaaaaa' });
    expect(result.answer).toContain('第一步');
    expect(result.answer).not.toContain('87');
  });
  it('非 data 型 → 卡片全部丢弃（含兜底/直连路径已挂的）', async () => {
    prisma.assistantConversation.create.mockResolvedValue({ ...mockConversation, messages: [] });
    prisma.assistantMessage.create.mockResolvedValue({ id: 'msg-1' });
    model.chat.mockResolvedValue({ text: '到项目管理里操作即可。' });
    // 直接验证返回 cards 恒空（无工具路径本就无卡；闸在返回前统一清）
    const result = await service.chat({ message: '怎么发布公告' }, { guestKey: 'guest-aaaaaaaa' });
    expect(result.cards).toEqual([]);
  });
});
```

- [ ] **Step 2: 跑测失败。**

- [ ] **Step 3: 实现**：
1. **grounding 语料累积**：`chat()` 里 `const grounding: string[] = [SYSTEM_KNOWLEDGE, ragContext?.block ?? '', dto.message];` 传入 `handleNormalChat`/`handleDirectToolCall`/`handleFallbackWithGlobalOverview`（参数追加 `grounding?: string[]`，缺省不累积）；各工具执行处 `grounding?.push(JSON.stringify(result).slice(0, 8000))`。
2. **出口咽喉**（chat() 内，`stripEnglish` 之后、空答守卫之前）：
```ts
const corpus = grounding.join('\n');
let v = verifyAnswer(answer, corpus);
if (v.unsourcedNumberSentences.length || v.ungroundedQuoteTerms.length) {
  this.logger.warn(`出口校验违例：数字句 ${v.unsourcedNumberSentences.length}、无源引号 ${v.ungroundedQuoteTerms.length}——清洗重写`);
  try {
    const res = await this.model.chat([...messages, { role: 'user', content: `重写你的上一条回答：删除或改写以下无依据内容（数字必须来自真实资料，删掉整句也行；「」内菜单名无依据就去掉引号改为普通表述）。无依据数字句：${v.unsourcedNumberSentences.join('／')}；无依据引号词：${v.ungroundedQuoteTerms.join('／')}。其余内容保持不变。` }]);
    if (res.text?.trim()) answer = res.text.trim();
  } catch { /* 清洗失败走确定性处置 */ }
  v = verifyAnswer(answer, corpus); // 复验一次，不循环
  if (v.unsourcedNumberSentences.length) answer = stripSentences(answer, v.unsourcedNumberSentences);
  if (v.ungroundedQuoteTerms.length) {
    answer = dequoteTerms(answer, v.ungroundedQuoteTerms);
    if (!answer.includes('以系统页面为准')) answer += '\n\n（具体界面以系统页面为准）';
  }
}
```
（`messages` 需在此作用域可见——chat() 已组装，直接用。）
3. **卡片闸**（校验后、落库前）：
```ts
const askedChart = /图表|图示|画图|趋势图|分布图/.test(dto.message);
if (qType !== 'data' && !askedChart && cards.length > 0) {
  this.logger.log(`卡片闸：${qType} 型问题丢弃 ${cards.length} 张卡`);
  cards.length = 0;
}
```
4. `cleanUnsourcedClaims`（Task 3 引用的 typed 非 data 严判命中路径）实现为：复用上述清洗提示词的单轮调用，返回清洗文本。

- [ ] **Step 4: 全量通过；提交**（`feat(assistant): L3 出口硬闸——数字/引号溯源+清洗重写+按型卡片闸`）。

### Task 5: 前端 chips 收口（web）

**Files:**
- Modify: `apps/web/src/components/assistant/chat-panel.tsx:16-21,69-70`

- [ ] **Step 1: 改造**（chips 由「答文含数字+单位」改为「本轮有图表卡」）：

```tsx
function getFallbackFollowUps(msg: Message): string[] {
  const hasChart = (msg.cards ?? []).some((c) => c.type === 'chart');
  if (hasChart) return ["帮我生成图表", "这些数据有变化趋势吗？"];
  return msg.content.length > 200
    ? ["能再详细一点吗？", "还有哪些相关的信息？"]
    : ["能展开说说吗？"];
}
```
调用点：`const fallbacks = isLastBot && msg.content ? getFallbackFollowUps(msg) : undefined;`（`AssistantCard` 的 `type` 字段名以 `types.ts` 实测为准，chart 卡类型值先核对）。

- [ ] **Step 2: web tsc + 既有 chips 相关测试（如有）通过；提交**（`fix(web): 水叮当跟问 chips 只在有图表卡时出——答文含数字不再触发`）。

### Task 6: spec 修正 + 回归 + 冒烟 + verify

- [ ] **Step 1: spec 修正**（`2026-12-29-assistant-pipeline-constraints-design.md` L2 节）：非 data 型命中严判式改为「清洗重写（去除无源断言），不灌概览；data/general 型才走 overview 兜底」；数字溯源语料补「∪ SYSTEM_KNOWLEDGE」。提交。
- [ ] **Step 2: 全量回归**：`pnpm --filter api test -- assistant`（router/verifier/service/card-gate 全绿）。
- [ ] **Step 3: 实机冒烟**（用 Swhi-CGZX-05，勿用用户在线账号）：
  - 「采购经办人怎么发布公告」→ 无统计 preamble、无卡片、答文聚焦步骤；
  - 「现在在库供应商有多少」→ TOOL_CALL+卡片+数字可溯源；
  - 「介绍一下这个平台」→ LLM 分型日志可查（`问题分型:` 行）。
- [ ] **Step 4: `pnpm verify` 全绿；提交收尾。**

## Self-Review

- Spec 覆盖：L0=Task1/3、L1=Task3、L2=Task3、L3=Task2/4、L4=Task5、测试矩阵=各任务+Task6。✓
- 占位符：Task 3 Step 1 第三例已注明去占位行；其余无 TBD。✓
- 类型一致：`QuestionType` 六值贯穿；`verifyAnswer` 返回结构与消费点一致；`grounding` 数组穿参同名。✓
- 既有行为保护：匿名兜底文案、直连工具路径、卡片压缩摘要、RAG 尾注时序全部不动。✓
