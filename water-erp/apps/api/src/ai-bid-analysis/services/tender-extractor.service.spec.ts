import { Logger } from '@nestjs/common';
import { TenderExtractorService } from './tender-extractor.service';
import { stableReqId } from '../utils/requirement-id';
import { LlmService, LlmUsage } from '../../local-ai/llm.service';
import {
  TENDER_REQUIREMENTS_CHUNK_PROMPT,
  TENDER_REQUIREMENTS_CHUNK_PROMPT_VERSION,
  TENDER_REQUIREMENTS_PROMPT,
  TENDER_REQUIREMENTS_PROMPT_VERSION,
  TENDER_REQUIREMENTS_SCHEMA,
} from '../prompts/tender-requirements.prompt';
import { deterministicSeed } from '../utils';
import { TenderPage } from '../types';
import { CHUNK_MAX_CHARS } from '../utils/tender-chunks';
import * as tokenBudget from '../utils/token-budget';
import { CONTAIN_MIN_CHARS, mergeChunkResults } from './tender-extractor.service';

describe('TenderExtractorService', () => {
  it('extract 返回的 requirement id 经稳定化（非 LLM 原始 q1/t1）', async () => {
    const llm = {
      chatJson: jest.fn().mockResolvedValue({
        projectName: 'p',
        projectType: 't',
        technicalRequirements: [
          { id: 't1', category: '技术', content: '工期365天', isStarred: true, weight: 10 },
        ],
        qualificationRequirements: [],
        commercialRequirements: [],
        priceEvaluationMethod: 'x',
        scoringRules: {
          technicalMax: 0,
          commercialMax: 0,
          priceMax: 0,
          technicalWeights: {},
          commercialWeights: {},
          priceMethod: '',
          notes: '',
        },
      }),
    } as any;
    const svc = new TenderExtractorService(llm);
    const out = await svc.extract('tender text', 'task-1');
    expect(out.technicalRequirements![0].id).toBe(
      stableReqId('technical', '工期365天'),
    );
    expect(out.technicalRequirements![0].id).not.toBe('t1');
  });
});

// ───────── 分块提取（P0：千页招标文件） ─────────
const pagesOf = (n: number, text = 'x'): TenderPage[] => Array.from({ length: n }, (_, i) => ({ page: i + 1, text }));
const chunkSeed = (i: number, taskId = 'task-1') => deterministicSeed(`${taskId}:tender-chunk:${i}`);

/** 带延迟的桩：记录并发峰值；每次调用触发一次 onUsage */
function stubLLM(impl?: (a: { user: string; seed?: number }) => unknown | Promise<unknown>) {
  let inFlight = 0;
  let peak = 0;
  const chatJson = jest.fn(async (
    _system: string,
    user: string,
    _t: number,
    _signal: unknown,
    seed?: number,
    options?: { onUsage?: (u: LlmUsage) => void },
  ) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    try {
      await new Promise((r) => setTimeout(r, 5));
      options?.onUsage?.({ promptTokens: 1, completionTokens: 1, promptCacheHitTokens: 0, promptCacheMissTokens: 1, model: 'm' });
      return impl ? impl({ user, seed }) : {};
    } finally {
      inFlight--;
    }
  });
  const svc = new TenderExtractorService({ chatJson } as unknown as LlmService);
  (svc as unknown as { retryDelayMs: number }).retryDelayMs = 0;
  return { svc, chatJson, peak: () => peak };
}

describe('extractChunked', () => {
  it('500 页 → 7 块、7 次调用、并发峰值 ≤ 4、seed 逐块不同', async () => {
    const { svc, chatJson, peak } = stubLLM();
    const out = await svc.extractChunked(pagesOf(500), 'task-1');
    expect(out.chunks).toBe(7);
    expect(chatJson).toHaveBeenCalledTimes(7);
    expect(peak()).toBeLessThanOrEqual(4);
    expect(peak()).toBeGreaterThan(1);
    const seeds = chatJson.mock.calls.map((c) => c[4]);
    expect(new Set(seeds).size).toBe(7);
    expect(seeds[1]).toBe(chunkSeed(1));
  });

  it('提示词带本块位置且逐块不同', async () => {
    const { svc, chatJson } = stubLLM();
    await svc.extractChunked(pagesOf(500), 'task-1');
    const users: string[] = chatJson.mock.calls.map((c) => c[1]);
    expect(users[1]).toContain('第78至157页，全文共500页');
    expect(users[0]).toContain('【第1页】\nx');
    expect(new Set(users).size).toBe(7);
  });

  it('返回值带页数与块数（供汇总日志用）', async () => {
    const { svc } = stubLLM();
    const out = await svc.extractChunked(pagesOf(500), 'task-1');
    expect([out.pages, out.chunks]).toEqual([500, 7]);
  });

  it('最后一块的提示词以本块节选结尾：节选之后不再拼接任何内容', async () => {
    const { svc, chatJson } = stubLLM();
    await svc.extractChunked(pagesOf(500), 'task-1');
    const users: string[] = chatJson.mock.calls.map((c) => c[1]);
    // 最后一块 = 前一块末尾重叠的 3 页（463–465）+ 466–500 页
    const tail = Array.from({ length: 38 }, (_, i) => `【第${463 + i}页】\nx`).join('\n\n');
    expect(users[6].endsWith(`节选内容：\n${tail}`)).toBe(true);
  });

  it('某块把条款数组返回 null 不影响整体', async () => {
    const { svc } = stubLLM(({ seed }) => (seed === chunkSeed(2) ? { technicalRequirements: null } : { technicalRequirements: [{ content: `条款-${seed}` }] }));
    const out = await svc.extractChunked(pagesOf(500), 'task-1');
    expect(out.requirements.technicalRequirements).toHaveLength(6);
  });

  it('失败块原位补发一轮后成功，不重发其它块', async () => {
    const attempts = new Map<number, number>();
    const { svc, chatJson } = stubLLM(({ seed }) => {
      const n = (attempts.get(seed!) ?? 0) + 1;
      attempts.set(seed!, n);
      if (seed === chunkSeed(1) && n === 1) throw new Error('boom');
      return { technicalRequirements: [{ content: `条款-${seed}` }] };
    });
    const out = await svc.extractChunked(pagesOf(500), 'task-1');
    expect(chatJson).toHaveBeenCalledTimes(8);
    expect(out.chunks).toBe(7);
    expect(attempts.get(chunkSeed(1))).toBe(2);
    expect([...attempts.values()].filter((n) => n === 1)).toHaveLength(6);
    expect(out.requirements.technicalRequirements).toHaveLength(7);
  });

  it('补发后仍失败则抛出该错误', async () => {
    const err = new Error('still down');
    const { svc, chatJson } = stubLLM(({ seed }) => {
      if (seed === chunkSeed(1)) throw err;
      return {};
    });
    await expect(svc.extractChunked(pagesOf(500), 'task-1')).rejects.toBe(err);
    expect(chatJson).toHaveBeenCalledTimes(8);
  });

  it('onUsage 逐次透传', async () => {
    const { svc } = stubLLM();
    const onUsage = jest.fn();
    await svc.extractChunked(pagesOf(500), 'task-1', onUsage);
    expect(onUsage).toHaveBeenCalledTimes(7);
  });

  it('超长单页按字数硬切成伪页片段，逐块送出、不触发闸门', async () => {
    const { svc, chatJson } = stubLLM();
    const out = await svc.extractChunked([{ page: 1, text: '字'.repeat(1_600_000) }], 'task-1');
    expect(out.chunks).toBe(34);
    expect(chatJson).toHaveBeenCalledTimes(34);
    expect(chatJson.mock.calls[0][1]).toContain('第1页，第1/34部分，全文共1页');
    const sent = chatJson.mock.calls.map((c) => (c[1] as string).split('节选内容：\n')[1].length);
    expect(Math.max(...sent)).toBeLessThanOrEqual(CHUNK_MAX_CHARS + '【第1页】\n'.length);
    // 切片不丢字：送出的正文加起来 = 原页字数（34 个页标记另计）
    expect(sent.reduce((s, n) => s + n, 0) - 34 * '【第1页】\n'.length).toBe(1_600_000);
  });

  // 每块最多 48,000 字，正常输入离模型上限很远，这道闸靠真实输入顶不到（此前靠超长的澄清答疑文本触发，该入口已去掉）。
  // 这里让闸只在最后一块上拦下，验证每一块都先过闸、全部通过才发第一块。
  it('每一块的提示词都先过 token 闸：最后一块被拦下 → ContextOverflowError 且零调用', async () => {
    const gate = jest.spyOn(tokenBudget, 'assertInputWithinBudget');
    let checked = 0;
    gate.mockImplementation(() => {
      checked += 1;
      if (checked === 7) throw new tokenBudget.ContextOverflowError();
    });
    try {
      const { svc, chatJson } = stubLLM();
      await expect(svc.extractChunked(pagesOf(500), 'task-1')).rejects.toThrow(tokenBudget.ContextOverflowError);
      expect(gate).toHaveBeenCalledTimes(7);
      expect(chatJson).not.toHaveBeenCalled();
    } finally {
      gate.mockRestore();
    }
  });

  // ── 边界 ──
  it('节选正文里的 $&、$`、$\' 原样进入提示词（占位符一律用函数形式替换）', async () => {
    const { svc, chatJson } = stubLLM();
    const text = "单价 $& 万元，暂定 $$ 或 $` 或 $' 这里";
    await svc.extractChunked([{ page: 1, text }], 'task-1');
    expect(chatJson.mock.calls[0][1]).toContain(`节选内容：\n【第1页】\n${text}`);
  });

  it('系统提示词与单发 extract 相同，温度 0', async () => {
    const { svc, chatJson } = stubLLM();
    await svc.extractChunked(pagesOf(3), 'task-1');
    const single = stubLLM(() => ({ qualificationRequirements: [], technicalRequirements: [], commercialRequirements: [] }));
    await single.svc.extract('t', 'task-1');
    expect(chatJson.mock.calls[0][0]).toBe(single.chatJson.mock.calls[0][0]);
    expect(chatJson.mock.calls.map((c) => c[2])).toEqual([0]);
  });

  it('节选 = 每页「【第N页】+ 换行 + 页文本」，页间空一行；节选之后不拼接任何内容', async () => {
    const { svc, chatJson } = stubLLM();
    const out = await svc.extractChunked([
      { page: 4, text: '甲' },
      { page: 5, text: '乙' },
    ]);
    const user = chatJson.mock.calls[0][1] as string;
    expect(user.endsWith('节选内容：\n【第4页】\n甲\n\n【第5页】\n乙')).toBe(true);
    expect(user).toContain('（第4至5页，全文共2页）');
    expect([out.pages, out.chunks]).toEqual([2, 1]);
    // 没给任务号就不带种子
    expect(chatJson.mock.calls[0][4]).toBeUndefined();
  });

  it('没有页 → 不发请求，返回空的条款清单与默认结构', async () => {
    const { svc, chatJson } = stubLLM();
    const out = await svc.extractChunked([], 'task-1');
    expect(chatJson).not.toHaveBeenCalled();
    expect([out.pages, out.chunks, out.duplicatesRemoved]).toEqual([0, 0, 0]);
    expect(out.requirements.technicalRequirements).toEqual([]);
    expect(out.requirements.projectName).toBe('');
    expect(out.requirements.scoringRules.technicalWeights).toEqual({});
  });

  it('几块都失败时抛出块序靠前的那一块的错误；补发仍失败的块各自只补一次', async () => {
    const err3 = new Error('third down');
    const err1 = new Error('first down');
    const attempts = new Map<number, number>();
    const { svc, chatJson } = stubLLM(({ seed }) => {
      attempts.set(seed!, (attempts.get(seed!) ?? 0) + 1);
      if (seed === chunkSeed(1)) throw err1;
      if (seed === chunkSeed(3)) throw err3;
      return {};
    });
    await expect(svc.extractChunked(pagesOf(500), 'task-1')).rejects.toBe(err1);
    expect(chatJson).toHaveBeenCalledTimes(9);
    expect([attempts.get(chunkSeed(1)), attempts.get(chunkSeed(3)), attempts.get(chunkSeed(0))]).toEqual([2, 2, 1]);
  });
});

describe('mergeChunkResults', () => {
  const T = (content: string, isStarred = false) => ({ content, isStarred, weight: 10 });

  it('同一条款跨块重复（重叠区）：留先出现者、★ 取或、计 1 条去重', () => {
    const m = mergeChunkResults([{ technicalRequirements: [T('洞身开挖严禁欠挖', false)] }, { technicalRequirements: [T('洞身开挖严禁欠挖', true)] }]);
    expect([m.requirements.technicalRequirements.length, m.requirements.technicalRequirements[0].isStarred, m.exactDuplicates, m.containedMerged, m.duplicatesRemoved]).toEqual([1, true, 1, 0, 1]);
  });

  it('前块的半句并入后块的完整条款：留长的、顺序按首次出现、计 1 条并入、★ 带过去', () => {
    const m = mergeChunkResults([
      { technicalRequirements: [T('洞身开挖严禁欠挖', true), T('★投标人须具备一级建造师注册证书，且', true)] },
      { technicalRequirements: [T('投标人须具备一级建造师注册证书，且近三年无不良行为记录', false)] },
    ]);
    expect(m.requirements.technicalRequirements.map((x) => x.content)).toEqual(['洞身开挖严禁欠挖', '投标人须具备一级建造师注册证书，且近三年无不良行为记录']);
    expect([m.requirements.technicalRequirements[1].isStarred, m.containedMerged]).toEqual([true, 1]);
  });

  it('链式包含 A⊂B⊂C：只留 C，★ 一路传到 C，计 2 条并入', () => {
    const c = '隧洞衬砌混凝土强度等级不得低于C30';
    const m = mergeChunkResults([{ technicalRequirements: [T(c, true)] }, { technicalRequirements: [T(`${c}，并满足耐久性要求`, false)] }, { technicalRequirements: [T(`${c}，并满足耐久性要求，抗渗等级不低于W8`, false)] }]);
    expect([m.requirements.technicalRequirements.map((x) => x.content), m.requirements.technicalRequirements[0].isStarred, m.containedMerged]).toEqual([[`${c}，并满足耐久性要求，抗渗等级不低于W8`], true, 2]);
  });

  it('互不包含的两条都保留', () => {
    const m = mergeChunkResults([{ technicalRequirements: [T('工期不超过365日历天')] }, { technicalRequirements: [T('工期不超过365个日历天')] }]);
    expect([m.requirements.technicalRequirements.length, m.containedMerged, m.exactDuplicates]).toEqual([2, 0, 0]);
  });

  it('归一后不足 6 个字的短条目不参与并入（两个方向都不并）', () => {
    expect(CONTAIN_MIN_CHARS).toBe(6);
    const a = mergeChunkResults([{ technicalRequirements: [T('合格')] }, { technicalRequirements: [T('质量验收合格后方可进入下道工序')] }]);
    const b = mergeChunkResults([{ technicalRequirements: [T('质量验收合格后方可进入下道工序', true)] }, { technicalRequirements: [T('合格')] }]);
    expect([a.requirements.technicalRequirements.length, a.containedMerged]).toEqual([2, 0]);
    expect([b.requirements.technicalRequirements.length, b.containedMerged]).toEqual([2, 0]);
  });

  it('并入只在同一类别里进行：正文相同的技术条款与商务条款各留一条', () => {
    const m = mergeChunkResults([{ technicalRequirements: [T('近三年无不良行为记录')] }, { commercialRequirements: [{ content: '近三年无不良行为记录', isRequired: true }] }]);
    expect([m.requirements.technicalRequirements.length, m.requirements.commercialRequirements.length]).toEqual([1, 1]);
  });

  it('资格与商务条款的标志取或（isRequired）', () => {
    const m = mergeChunkResults([{ qualificationRequirements: [{ content: '具备水利水电工程施工总承包一级资质', isRequired: false }] }, { qualificationRequirements: [{ content: '具备水利水电工程施工总承包一级资质', isRequired: true }] }]);
    expect([m.requirements.qualificationRequirements.length, m.requirements.qualificationRequirements[0].isRequired]).toEqual([1, true]);
  });

  it('标量取第一个非空值', () => {
    const m = mergeChunkResults([{ technicalRequirements: [{ content: '工期365天' }], maxPrice: null }, { technicalRequirements: [{ content: '工期365天' }], maxPrice: 1980 }, { maxPrice: 1 }]);
    expect([m.requirements.technicalRequirements.length, m.duplicatesRemoved, m.requirements.maxPrice]).toEqual([1, 1, 1980]);
    expect(m.requirements.technicalRequirements[0].id).toBe(stableReqId('technical', '工期365天'));
  });

  it('对象逐叶取第一个非空值：前块空壳不顶掉后块真实值', () => {
    const m = mergeChunkResults([
      { scoringRules: { technicalMax: null, commercialMax: null, priceMax: null } },
      { scoringRules: { priceMax: 20 } },
      { scoringRules: { technicalMax: 60 } },
    ]);
    const s = m.requirements.scoringRules as Record<string, unknown>;
    expect([s.priceMax, s.technicalMax, s.commercialMax]).toEqual([20, 60, 0]);
  });

  it('null 数组当空数组；一块整体为 null 也不抛错', () => {
    const m = mergeChunkResults([{ qualificationRequirements: null, technicalRequirements: null, commercialRequirements: null }, null]);
    expect([m.requirements.qualificationRequirements, m.requirements.technicalRequirements, m.requirements.commercialRequirements]).toEqual([[], [], []]);
    expect(m.requirements.scoringRules.technicalWeights).toEqual({});
  });

  it('类型外的顶层键（keyDates）同样取第一个有内容的值', () => {
    const m = mergeChunkResults([{ keyDates: null }, { keyDates: { validityPeriod: '90天' } }]);
    expect(m.requirements.keyDates).toEqual({ validityPeriod: '90天' });
  });

  // ── 边界 ──
  it('条目不是对象、或 content 不是非空字符串的跳过', () => {
    const m = mergeChunkResults([{ technicalRequirements: ['字符串', null, 42, { content: '' }, { content: '   ' }, { content: 123 }, { id: 'x' }, T('有效条款')] }]);
    expect(m.requirements.technicalRequirements.map((x) => x.content)).toEqual(['有效条款']);
  });

  it('同一条款两块抄录只差标点、空白或 ★：按归一后的 id 去重，留先出现的那份原文', () => {
    const m = mergeChunkResults([
      { technicalRequirements: [T('工期不超过365日历天。', true)] },
      { technicalRequirements: [T('★工期 不超过365日历天，', false)] },
    ]);
    expect(m.requirements.technicalRequirements.map((x) => [x.content, x.isStarred])).toEqual([['工期不超过365日历天。', true]]);
    expect(m.exactDuplicates).toBe(1);
    expect(m.requirements.technicalRequirements[0].id).toBe(stableReqId('technical', '工期不超过365日历天。'));
  });

  it('id 一律按正文重新派生，不采信模型给的 id', () => {
    const m = mergeChunkResults([{ technicalRequirements: [{ id: 't1', content: '甲条款' }, { id: 't1', content: '乙条款' }] }]);
    expect(m.requirements.technicalRequirements.map((x) => x.id)).toEqual([stableReqId('technical', '甲条款'), stableReqId('technical', '乙条款')]);
    expect(m.exactDuplicates).toBe(0);
  });

  it('空串、全空对象都算没给：取第一个有内容的值；所有块都没给的叶子不写键', () => {
    const m = mergeChunkResults([
      { projectName: '', projectType: '   ', scoringRules: { notes: '', technicalWeights: {} } },
      { projectName: '甲项目', scoringRules: { notes: null, technicalWeights: { feasibility: 0 } } },
    ]);
    expect([m.requirements.projectName, m.requirements.projectType]).toEqual(['甲项目', '']);
    expect(m.requirements.scoringRules.notes).toBe('');
    // 0 是有内容的值，不会被当成空
    expect(m.requirements.scoringRules.technicalWeights).toEqual({ feasibility: 0 });
  });

  it('嵌套对象逐叶合并：不同块给出的不同键各取第一个非空值', () => {
    const m = mergeChunkResults([{ scoringRules: { technicalWeights: { feasibility: 20 } } }, { scoringRules: { technicalWeights: { equipment: 10 }, technicalWeights2: undefined } }]);
    expect(m.requirements.scoringRules.technicalWeights).toEqual({ feasibility: 20, equipment: 10 });
  });

  it('0 与 false 是有内容的值，不跳过', () => {
    const m = mergeChunkResults([{ maxPrice: 0 }, { maxPrice: 999 }]);
    expect(m.requirements.maxPrice).toBe(0);
  });

  it('评分规则不是对象时（模型给了个字符串）保留默认结构，不让它进结果', () => {
    const m = mergeChunkResults([{ scoringRules: '综合评分法' }]);
    expect(m.requirements.scoringRules).toEqual({
      technicalMax: 0,
      commercialMax: 0,
      priceMax: 0,
      technicalWeights: {},
      commercialWeights: {},
      priceMethod: '',
      notes: '',
    });
  });

  it('输入为空 → 三个空清单与默认结构，计数全为 0', () => {
    const m = mergeChunkResults([]);
    expect([m.requirements.qualificationRequirements, m.requirements.technicalRequirements, m.requirements.commercialRequirements]).toEqual([[], [], []]);
    expect([m.duplicatesRemoved, m.exactDuplicates, m.containedMerged]).toEqual([0, 0, 0]);
    expect(m.requirements.scoringRules).toEqual({
      technicalMax: 0,
      commercialMax: 0,
      priceMax: 0,
      technicalWeights: {},
      commercialWeights: {},
      priceMethod: '',
      notes: '',
    });
  });
});

describe('extract（单发）', () => {
  it('正文里的 $&、$`、$$ 原样进入提示词（占位符用函数形式替换）', async () => {
    const { svc, chatJson } = stubLLM(() => ({ qualificationRequirements: [], technicalRequirements: [], commercialRequirements: [] }));
    const text = '单价 $& 万元，暂定 $$ 或 $` 这里';
    await svc.extract(text, 'task-1');
    expect(chatJson.mock.calls[0][1]).toContain(`招标文件内容：\n${text}\n`);
    expect(chatJson.mock.calls[0][4]).toBe(deterministicSeed('task-1:tender-extract'));
  });
  it('onUsage 透传给 chatJson', async () => {
    const { svc } = stubLLM(() => ({ qualificationRequirements: [], technicalRequirements: [], commercialRequirements: [] }));
    const onUsage = jest.fn();
    await svc.extract('t', 'task-1', onUsage);
    expect(onUsage).toHaveBeenCalledTimes(1);
  });
});

describe('tender-requirements prompts', () => {
  it('单发提示词重构后与改造前逐字一致（版本 = 改造前正文的哈希）', () => {
    expect(TENDER_REQUIREMENTS_PROMPT_VERSION).toBe('single-2bdc9cb3');
    expect(TENDER_REQUIREMENTS_PROMPT).toContain('{{TENDER_TEXT}}');
  });
  it('分块提示词与合成文本实测过的版本逐字一致（版本哈希钉死，改词必红）', () => {
    expect(TENDER_REQUIREMENTS_CHUNK_PROMPT_VERSION).toBe('chunked-ac98eaed');
  });
  it('原提示词重构后关键内容仍在', () => {
    expect(TENDER_REQUIREMENTS_PROMPT).toContain('穷尽');
    expect(TENDER_REQUIREMENTS_PROMPT).toContain('输出 JSON 格式：');
    expect(TENDER_REQUIREMENTS_PROMPT.match(/\n\d\. /g)).toHaveLength(7);
    expect(TENDER_REQUIREMENTS_SCHEMA.startsWith('输出 JSON 格式：\n{')).toBe(true);
    expect(TENDER_REQUIREMENTS_SCHEMA.endsWith('}\n\n')).toBe(true);
  });
  it('分块提示词含禁凑数规则、复用同一 schema、不含穷尽', () => {
    expect(TENDER_REQUIREMENTS_CHUNK_PROMPT).toContain('严禁为了凑数量');
    expect(TENDER_REQUIREMENTS_CHUNK_PROMPT).toContain('{{POSITION}}');
    expect(TENDER_REQUIREMENTS_CHUNK_PROMPT).toContain('{{EXCERPT}}');
    expect(TENDER_REQUIREMENTS_CHUNK_PROMPT).toContain(TENDER_REQUIREMENTS_SCHEMA);
    expect(TENDER_REQUIREMENTS_CHUNK_PROMPT).not.toContain('穷尽');
    // 分块提示词里 schema 之后只换行不空行（schema 自带末尾空行）
    expect(TENDER_REQUIREMENTS_CHUNK_PROMPT).toContain(`${TENDER_REQUIREMENTS_SCHEMA}\n顶层字段（`);
  });
  it('提示词版本由正文哈希得出，两种提示词版本不同', () => {
    expect(TENDER_REQUIREMENTS_PROMPT_VERSION).toMatch(/^[a-z]+-[0-9a-f]{8}$/);
    expect(TENDER_REQUIREMENTS_CHUNK_PROMPT_VERSION).toMatch(/^[a-z]+-[0-9a-f]{8}$/);
    expect(TENDER_REQUIREMENTS_PROMPT_VERSION).not.toBe(TENDER_REQUIREMENTS_CHUNK_PROMPT_VERSION);
  });
});

// ───────── 分块提取的汇总日志（部署后第一个项目靠这一行确认新管线在跑） ─────────
describe('extractChunked 汇总日志', () => {
  it('完成时打一行：页数、块数、条款数、去重与并入条数、用时', async () => {
    const { svc } = stubLLM(() => ({}));
    const lines: string[] = [];
    const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    try {
      await svc.extractChunked(pagesOf(500), 'task-1');
    } finally {
      logSpy.mockRestore();
    }
    const summary = lines.filter((line) => line.includes('招标条款分块提取完成'));
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatch(/^招标条款分块提取完成：500 页 \/ \d+ 块；条款 \d+ 条（跨块去重 \d+、半句并入 \d+），用时 \d+ ms$/);
  });
});
