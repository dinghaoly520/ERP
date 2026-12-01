import { RequirementMatcherService, fillPrompt } from './requirement-matcher.service';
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

// ───────── 提示词排列与占位符填入（P0：条款比对调序——同日对照实测准确率不变、第 2 批起吃到前缀缓存） ─────────
describe('RequirementMatcherService — 提示词排列与占位符填入', () => {
  const two: TenderRequirements = {
    projectName: 'p', projectType: 't',
    technicalRequirements: [
      { id: 'T1', category: '技术', content: '工期不超过365日历天', isStarred: true, weight: 10 },
      { id: 'T2', category: '技术', content: '项目经理具备一级建造师执业资格', isStarred: false, weight: 5 },
    ],
    qualificationRequirements: [], commercialRequirements: [],
    priceEvaluationMethod: 'x',
    scoringRules: { technicalMax:0, commercialMax:0, priceMax:0, technicalWeights:{}, commercialWeights:{}, priceMethod:'', notes:'' },
  };
  const fileIds = { technical: 'fa-tech', business: 'fa-biz' };
  const pages = [
    { file: 'technical', page: 1, text: '我司承诺工期 360 日历天完成全部施工。' },
    { file: 'technical', page: 2, text: '项目经理张某持有一级建造师执业资格证书。' },
    { file: 'business', page: 3, text: '商务文件第 3 页。' },
  ];
  const reqJson = JSON.stringify([
    { seq: 1, content: '工期不超过365日历天', isStarred: true },
    { seq: 2, content: '项目经理具备一级建造师执业资格', isStarred: false },
  ]);
  /** 只记录提示词、按 seq 回填的桩 */
  function stubLLM() {
    const chatJson = jest.fn().mockImplementation((_sys: string, prompt: string) => {
      const seqs = [...prompt.matchAll(/"seq":(\d+)/g)].map((m) => Number(m[1]));
      return Promise.resolve({
        responses: seqs.map((seq) => ({ seq, status: 'met', excerpt: `摘录${seq}`, file: 'technical', page: 1, confidence: 0.9 })),
      });
    });
    return { svc: new RequirementMatcherService({ chatJson } as any), chatJson };
  }
  const firstPrompt = (chatJson: jest.Mock): string => chatJson.mock.calls[0][1] as string;

  it('提示词里标书在前、条款在后（各批相同的前缀才能吃到前缀缓存）', async () => {
    const { svc, chatJson } = stubLLM();
    await svc.match(two, pages, fileIds, 'task-1');
    const prompt = firstPrompt(chatJson);
    expect(prompt.indexOf('## 投标文件分页文本')).toBeGreaterThan(0);
    expect(prompt.indexOf('## 投标文件分页文本')).toBeLessThan(prompt.indexOf('## 招标要求条目'));
  });

  it('两段原样对调、各带首尾空行：标书段之后才是条款段，再之后是「任务」', async () => {
    const { svc, chatJson } = stubLLM();
    await svc.match(two, pages, fileIds, 'task-1');
    const prompt = firstPrompt(chatJson);
    // 开头两行说明不动
    expect(prompt.startsWith('你是招投标响应核查专家。下面给出【招标要求条目】（每条带 seq 序号）与【投标文件分页文本】。\n')).toBe(true);
    expect(prompt).toContain(
      `## 投标文件分页文本（每页含 file 标识与 page 页码）\n${JSON.stringify(pages)}\n\n`
      + `## 招标要求条目（JSON，含 seq 序号）\n${reqJson}\n\n## 任务\n`,
    );
  });

  it('标书页文本里的 $$、$&、$`、$\' 原样进入提示词（不当成替换符解释）', async () => {
    const tricky = [{ file: 'technical', page: 1, text: '甲$$乙$&丙$`丁$\'戊' }];
    const { svc, chatJson } = stubLLM();
    await svc.match(two, tricky, fileIds, 'task-1');
    const prompt = firstPrompt(chatJson);
    expect(prompt).toContain(`页码）\n${JSON.stringify(tricky)}\n\n## 招标要求条目`);
    expect(prompt).toContain(`\n${reqJson}\n\n## 任务\n`);
  });

  it('标书页文本里出现字面量 {{REQUIREMENTS}} 时原样保留，不被当成占位符', async () => {
    const quoted = [{ file: 'technical', page: 1, text: '照抄 {{REQUIREMENTS}} 与 {{PAGES}}' }];
    const { svc, chatJson } = stubLLM();
    await svc.match(two, quoted, fileIds, 'task-1');
    const prompt = firstPrompt(chatJson);
    expect(prompt).toContain(`页码）\n${JSON.stringify(quoted)}\n\n## 招标要求条目（JSON，含 seq 序号）\n${reqJson}\n\n## 任务\n`);
  });

  it('fillPrompt：模板里没给值的占位符原样保留（不写成 undefined，也不删掉）', () => {
    expect(fillPrompt('甲{{A}}乙{{B}}丙', { A: 'a' })).toBe('甲a乙{{B}}丙');
  });

  it('fillPrompt：填进去的内容不再被扫描，也不当成替换符', () => {
    const tick = '`';
    const apos = "'";
    const slots = { A: '{{B}} $& $$', B: '$' + tick + ' $' + apos };
    // A 的内容里有 {{B}}：一次性填入后它不会被 B 的内容顶掉；$$、$&、$`、$' 也都原样
    expect(fillPrompt('{{A}}|{{B}}', slots)).toBe('{{B}} $& $$|$' + tick + ' $' + apos);
  });
});
