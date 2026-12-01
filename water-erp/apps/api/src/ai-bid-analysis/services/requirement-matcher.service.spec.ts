import { RequirementMatcherService } from './requirement-matcher.service';
import type { TenderRequirements } from '../types';
import { LlmUsage } from '../../local-ai/llm.service';
import { deterministicSeed } from '../utils';
import { CHINESE_TOKEN_DENSITY, MAX_INPUT_TOKENS, estimateInputTokens } from '../utils/token-budget';

describe('RequirementMatcherService', () => {
  const req: TenderRequirements = {
    projectName: 'p', projectType: 't',
    technicalRequirements: [
      { id: 'STABLE_T1', category: '技术', content: '工期不超过365日历天', isStarred: true, weight: 10 },
    ],
    qualificationRequirements: [], commercialRequirements: [],
    priceEvaluationMethod: 'x',
    scoringRules: { technicalMax:0, commercialMax:0, priceMax:0, technicalWeights:{}, commercialWeights:{}, priceMethod:'', notes:'' },
  };
  const pages = [
    { file: 'technical', page: 1, text: '我司承诺工期 360 日历天完成全部施工。' },
  ];

  it('LLM 回填 seq，matcher 映射回 stableId（prompt 不含 hash id）', async () => {
    const llm = { chatJson: jest.fn().mockResolvedValue({ responses: [
      { seq: 1, status: 'met', excerpt: '承诺工期 360 日历天', file: 'technical', page: 1, confidence: 0.9 },
    ] }) } as any;
    const svc = new RequirementMatcherService(llm);
    const out = await svc.match(req, pages, { technical: 'fa-tech', business: 'fa-biz' }, 'task-1');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      requirementId: 'STABLE_T1', status: 'met',   // seq=1 → stableId
      tenderContent: '工期不超过365日历天', isStarred: true,
      excerpt: '承诺工期 360 日历天',
      location: { fileId: 'fa-tech', page: 1 }, confidence: 0.9,
    });
    const calledPrompt = llm.chatJson.mock.calls[0][1] as string;
    expect(calledPrompt).not.toContain('STABLE_T1');   // hash id 不进 prompt
    expect(calledPrompt).toContain('"seq":1');
  });

  it('not_found 时 location 为 null', async () => {
    const llm = { chatJson: jest.fn().mockResolvedValue({ responses: [
      { seq: 1, status: 'not_found', excerpt: '', file: null, page: null, confidence: 0.3 },
    ] }) } as any;
    const out = await svcMatch(llm);
    expect(out[0].location).toBeNull();
  });

  it('缺页号/文件时 location 降级 null', async () => {
    const llm = { chatJson: jest.fn().mockResolvedValue({ responses: [
      { seq: 1, status: 'partial', excerpt: 'x', file: 'business', page: null, confidence: 0.5 },
    ] }) } as any;
    const out = await svcMatch(llm);
    expect(out[0].location).toBeNull(); // page 缺
  });

  it('LLM 回填未知 seq（越界）→ 该条丢弃不崩', async () => {
    const llm = { chatJson: jest.fn().mockResolvedValue({ responses: [
      { seq: 99, status: 'met', excerpt: 'x', file: 'technical', page: 1, confidence: 0.9 },
    ] }) } as any;
    const out = await svcMatch(llm);
    expect(out).toHaveLength(0);
  });

  it('LLM 返回 seq 为字符串时被强制为数字（不丢弃）', async () => {
    const llm = { chatJson: jest.fn().mockResolvedValue({ responses: [
      { seq: '1', status: 'met', excerpt: '承诺工期 360 日历天', file: 'technical', page: 1, confidence: 0.9 },
    ] }) } as any;
    const out = await svcMatch(llm);
    expect(out).toHaveLength(1);                              // 被强制，不是丢弃
    expect(out[0].requirementId).toBe('STABLE_T1');          // 正确映射回 stableId
  });

  it('LLM 返回重复 seq → 按 requirementId 去重（保留首条）', async () => {
    const llm = { chatJson: jest.fn().mockResolvedValue({ responses: [
      { seq: 1, status: 'met', excerpt: 'first', file: 'technical', page: 1, confidence: 0.9 },
      { seq: 1, status: 'partial', excerpt: 'dup', file: 'technical', page: 2, confidence: 0.5 },
    ] }) } as any;
    const out = await svcMatch(llm);
    expect(out).toHaveLength(1);                              // 去重：只一条
    expect(out[0].excerpt).toBe('first');                    // 保留首条
  });

  // ── 分块匹配（2026-08-18）：33 条条款单次输出的 JSON 超 LLM 输出上限被截断（finish_reason=length），
  //    第十二地质大队 requirementResponses 曾因此为 0。分批（默认 11 条/批）防截断。──
  it('超过单批上限时分多批调用并合并结果', async () => {
    const manyReq: TenderRequirements = {
      ...req,
      technicalRequirements: Array.from({ length: 23 }, (_, i) => ({
        id: `T${i + 1}`, category: '技术', content: `要求${i + 1}`, isStarred: false, weight: 1,
      })),
    };
    const llm = {
      chatJson: jest.fn().mockImplementation((_sys: string, prompt: string) => {
        const seqs = [...prompt.matchAll(/"seq":(\d+)/g)].map((m) => Number(m[1]));
        return Promise.resolve({
          responses: seqs.map((seq) => ({
            seq, status: 'met', excerpt: `摘录${seq}`, file: 'technical', page: 1, confidence: 0.9,
          })),
        });
      }),
    } as any;
    const out = await new RequirementMatcherService(llm).match(
      manyReq, pages, { technical: 'fa-tech', business: 'fa-biz' }, 'task-1',
    );
    expect(llm.chatJson).toHaveBeenCalledTimes(3);           // 23 条 → 11+11+1 三批
    expect(out).toHaveLength(23);
    expect(out[22]).toMatchObject({ requirementId: 'T23', excerpt: '摘录23' });
    expect(out[0].requirementId).toBe('T1');
  });

  it('单批失败不拖垮其余批次（部分成功）', async () => {
    const manyReq: TenderRequirements = {
      ...req,
      technicalRequirements: Array.from({ length: 23 }, (_, i) => ({
        id: `T${i + 1}`, category: '技术', content: `要求${i + 1}`, isStarred: false, weight: 1,
      })),
    };
    let call = 0;
    const llm = {
      chatJson: jest.fn().mockImplementation((_sys: string, prompt: string) => {
        call++;
        if (call === 2) return Promise.reject(new Error('LLM 输出被截断（finish_reason=length）'));
        const seqs = [...prompt.matchAll(/"seq":(\d+)/g)].map((m) => Number(m[1]));
        return Promise.resolve({
          responses: seqs.map((seq) => ({
            seq, status: 'met', excerpt: `摘录${seq}`, file: 'technical', page: 1, confidence: 0.9,
          })),
        });
      }),
    } as any;
    const out = await new RequirementMatcherService(llm).match(
      manyReq, pages, { technical: 'fa-tech', business: 'fa-biz' }, 'task-1',
    );
    expect(out).toHaveLength(12);                            // 批1(11) + 批2失败 + 批3(1)
    expect(out[0].requirementId).toBe('T1');
    expect(out[out.length - 1].requirementId).toBe('T23');
  });

  async function svcMatch(llm: any) {
    return new RequirementMatcherService(llm).match(req, pages, { technical: 'fa-tech', business: 'fa-biz' }, 'task-1');
  }
});

// ───────── token 闸与用量回调（P0：千页标书） ─────────
describe('RequirementMatcherService — token 闸与用量回调', () => {
  const one: TenderRequirements = {
    projectName: 'p', projectType: 't',
    technicalRequirements: [{ id: 'T1', category: '技术', content: '工期不超过365日历天', isStarred: true, weight: 10 }],
    qualificationRequirements: [], commercialRequirements: [],
    priceEvaluationMethod: 'x',
    scoringRules: { technicalMax:0, commercialMax:0, priceMax:0, technicalWeights:{}, commercialWeights:{}, priceMethod:'', notes:'' },
  };
  const many = (n: number): TenderRequirements => ({
    ...one,
    technicalRequirements: Array.from({ length: n }, (_, i) => ({
      id: `T${i + 1}`, category: '技术', content: `要求${i + 1}`, isStarred: false, weight: 1,
    })),
  });
  const fileIds = { technical: 'fa-tech', business: 'fa-biz' };
  const pages = [{ file: 'technical', page: 1, text: '我司承诺工期 360 日历天完成全部施工。' }];
  const usageOf = (n: number): LlmUsage => ({
    promptTokens: 10 * n, completionTokens: 1, promptCacheHitTokens: 0, promptCacheMissTokens: 10 * n, model: 'm',
  });
  /** 按提示词里的 seq 回填的桩；第 failAt 次调用直接失败（不触发 onUsage） */
  function stubLLM(onUsage?: (usage: LlmUsage) => void, failAt?: number) {
    let call = 0;
    const chatJson = jest.fn().mockImplementation((_sys: string, prompt: string, _t: number, _signal: unknown, _seed?: number, options?: { onUsage?: (u: LlmUsage) => void }) => {
      call++;
      if (call === failAt) return Promise.reject(new Error('LLM 输出被截断（finish_reason=length）'));
      options?.onUsage?.(usageOf(call));
      const seqs = [...prompt.matchAll(/"seq":(\d+)/g)].map((m) => Number(m[1]));
      return Promise.resolve({
        responses: seqs.map((seq) => ({ seq, status: 'met', excerpt: `摘录${seq}`, file: 'technical', page: 1, confidence: 0.9 })),
      });
    });
    return { svc: new RequirementMatcherService({ chatJson } as any), chatJson };
  }

  it('标书页超窗 → 不发请求、返回空数组', async () => {
    const { svc, chatJson } = stubLLM();
    const out = await svc.match(one, [{ file: 'technical', page: 1, text: '字'.repeat(1_600_000) }], fileIds, 'task-1');
    expect(chatJson.mock.calls.length).toBe(0);
    expect(out).toEqual([]);
  });

  it('闸门按整份提示词算：正文单独估计刚好不超，加上提示词其余部分超窗 → 同样不发', async () => {
    const justUnder = Math.floor(MAX_INPUT_TOKENS / CHINESE_TOKEN_DENSITY);
    expect(estimateInputTokens('字'.repeat(justUnder))).toBeLessThanOrEqual(MAX_INPUT_TOKENS);
    const { svc, chatJson } = stubLLM();
    const out = await svc.match(one, [{ file: 'technical', page: 1, text: '字'.repeat(justUnder) }], fileIds, 'task-1');
    expect(chatJson.mock.calls.length).toBe(0);
    expect(out).toEqual([]);
  });

  it('正文不超窗时照常发请求（闸门不误伤）', async () => {
    const near = Math.floor(MAX_INPUT_TOKENS / CHINESE_TOKEN_DENSITY) - 20_000;
    const { svc, chatJson } = stubLLM();
    const out = await svc.match(one, [{ file: 'technical', page: 1, text: '字'.repeat(near) }], fileIds, 'task-1');
    expect(chatJson.mock.calls.length).toBe(1);
    expect(out).toHaveLength(1);
  });

  it('onUsage 逐次透传：23 条分 3 批 → 回调 3 次，带回各自的用量', async () => {
    const onUsage = jest.fn();
    const { svc, chatJson } = stubLLM(onUsage);
    const out = await svc.match(many(23), pages, fileIds, 'task-1', onUsage);
    expect(chatJson).toHaveBeenCalledTimes(3);
    expect(onUsage).toHaveBeenCalledTimes(3);
    expect(onUsage.mock.calls.map(([u]) => (u as LlmUsage).promptTokens)).toEqual([10, 20, 30]);
    // 第 5 个参数仍是任务号，种子不变
    expect(chatJson.mock.calls.map((c) => c[4])).toEqual([
      deterministicSeed('task-1:req-match:0'),
      deterministicSeed('task-1:req-match:11'),
      deterministicSeed('task-1:req-match:22'),
    ]);
    expect(out).toHaveLength(23);
  });

  it('某一批失败（没拿到应答）→ 不产生那一次的用量回调，其余批次照常', async () => {
    const onUsage = jest.fn();
    const { svc } = stubLLM(onUsage, 2);
    const out = await svc.match(many(23), pages, fileIds, 'task-1', onUsage);
    expect(onUsage).toHaveBeenCalledTimes(2);
    expect(out).toHaveLength(12);
  });
});
