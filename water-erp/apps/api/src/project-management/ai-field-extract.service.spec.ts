import { AiFieldExtractService } from './ai-field-extract.service';
import { Logger } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import { LlmService } from '../local-ai/llm.service';
import { ProjectManagementModule } from './project-management.module';
import { CONSTRUCTION_RULE, EXTRACTION_PROMPT_VERSION } from './prompts/extraction.prompt';

/** 每条用例都静音并收集本服务的日志：汇总行走 log，校验不过与调用失败走 warn */
let logs: { log: jest.SpyInstance; warn: jest.SpyInstance };
beforeEach(() => {
  logs = {
    log: jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined),
    warn: jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined),
  };
});
afterEach(() => jest.restoreAllMocks());
const logText = () => logs.log.mock.calls.map((c) => String(c[0])).join('\n');
const warnText = () => logs.warn.mock.calls.map((c) => String(c[0])).join('\n');
const NONE = { value: null, provenance: 'none' };
/** 第 n 次模型调用的 user 段（下标从 0 起） */
const userPromptOf = (chatJson: jest.Mock, n = 0) => String(chatJson.mock.calls[n][1]);

const mk = (chatJson: any) => new AiFieldExtractService({ chatJson } as any);
const SPECS = [{ name: 'initiationDate', type: 'date' as const, label: '立项时间' }, { name: 'budget', type: 'number' as const, label: '采购预算价格（元）' }];

describe('AiFieldExtractService（2026-12-29 spec §3.1）', () => {
  it('正常提取：透出 value 与 provenance', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { initiationDate: { value: '2026年7月25日', provenance: 'verbatim', quote: '立项时间：2026年7月25日' }, budget: { value: 1200000, provenance: 'verbatim', quote: '预算 1200000 元' } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(r.initiationDate.value).toBe('2026年7月25日');
    expect(r.initiationDate.provenance).toBe('verbatim');
    expect(r.budget.value).toBe('1200000');
  });
  it('形状不过触发自修复重试一次：第二次调用带错误清单；仍不过的字段置 none', async () => {
    const chatJson = jest.fn()
      .mockResolvedValueOnce({ fields: { initiationDate: { value: '不是日期', provenance: 'magic', quote: '' }, budget: { value: 12, provenance: 'verbatim' } } })
      .mockResolvedValueOnce({ fields: { initiationDate: { value: null, provenance: 'verbatim', quote: '' }, budget: { value: 12, provenance: 'verbatim', quote: '预算 12 元' } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(chatJson).toHaveBeenCalledTimes(2);
    expect(String(chatJson.mock.calls[1][1])).toContain('上一次输出的问题');
    expect(r.initiationDate.value).toBeNull(); // verbatim 必须 value+quote 成对，null 值配 verbatim 判错 → 仍不过 → none
    expect(r.initiationDate.provenance).toBe('none');
    expect(r.budget.value).toBe('12');
  });
  it('verbatim 缺 quote、normalized 缺 note 判错；两次都失败整体置 none 不抛', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { initiationDate: { value: '2026年7月25日', provenance: 'verbatim' }, budget: { value: 1, provenance: 'normalized' } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(r.initiationDate.provenance).toBe('none');
    expect(r.budget.provenance).toBe('none');
  });
  it('LLM 抛错：不抛出，全字段 none', async () => {
    const chatJson = jest.fn().mockRejectedValue(new Error('down'));
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(r.initiationDate.provenance).toBe('none');
  });
  it('number 值字符串化、date 值须含可解析日期', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { initiationDate: { value: '2026年7月25日9:00', provenance: 'verbatim', quote: 'q' }, budget: { value: '120.5', provenance: 'verbatim', quote: 'q' } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(r.budget.value).toBe('120.5');
    expect(r.initiationDate.value).toBe('2026年7月25日9:00');
  });
});

// ── 以下为简报之外的补充：Task 1 审查沉淀到本任务的配套（未取到的五条、quote 长度、date 形态、
//    提示词版本的消费方、两种未取到来源的日志），以及实现里的判断都要有用例守着。
//    按数据循环的用例写成表驱动，每个输入各自成一条，红了直接报得出是哪个形态 ──

describe('AiFieldExtractService：未取到与留空（Task 1 审查沉淀的配套）', () => {
  const FOUR = [
    { name: 'a', type: 'string' as const, label: '甲' },
    { name: 'b', type: 'string' as const, label: '乙' },
    { name: 'c', type: 'string' as const, label: '丙' },
    { name: 'd', type: 'string' as const, label: '丁' },
  ];
  const [A] = FOUR;
  /** 始终合法的三个字段，用来证明自修复只针对出问题的字段 */
  const GOOD_A = { value: '甲', provenance: 'verbatim', quote: 'q' };
  const GOOD_B = { value: '乙', provenance: 'verbatim', quote: 'q' };
  const GOOD_D = { value: '丁', provenance: 'verbatim', quote: 'q' };

  it('模型自报未取到：{value:null, provenance:"none"} 合法，原样透出，不触发自修复', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: {
      initiationDate: { value: null, provenance: 'none' },
      budget: { value: '1200000', provenance: 'verbatim', quote: '预算 1200000 元' },
    } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(chatJson).toHaveBeenCalledTimes(1);
    expect(r.initiationDate).toEqual({ value: null, provenance: 'none' });
    expect(r.budget.value).toBe('1200000');
  });

  it('格式校验只对非空的 value 做：date 与 number 字段未取到时不算格式错', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { initiationDate: { value: null, provenance: 'none' }, budget: { value: null, provenance: 'none' } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(chatJson).toHaveBeenCalledTimes(1);
    expect(r).toEqual({ initiationDate: NONE, budget: NONE });
    expect(logs.warn).not.toHaveBeenCalled();
  });

  it('值非空却标 none：判错并触发自修复；二轮仍如此置 none', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: {
      initiationDate: { value: '2026年7月25日', provenance: 'none' },
      budget: { value: 1, provenance: 'verbatim', quote: 'q' },
    } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(chatJson).toHaveBeenCalledTimes(2);
    expect(userPromptOf(chatJson, 1)).toContain('provenance 不能是 "none"');
    expect(r.initiationDate).toEqual(NONE);
    expect(r.budget.value).toBe('1');
  });

  const BLANKS = [
    { title: '空串', quote: '', note: '' },
    { title: 'null', quote: null, note: null },
    { title: '缺键', quote: undefined, note: undefined },
    { title: '纯空白', quote: '   ', note: ' \n ' },
  ];

  it.each(BLANKS)('未取到字段的 quote/note 是$title：认作留空，原样透出为未取到', async ({ quote, note }) => {
    const entry: Record<string, unknown> = { value: null, provenance: 'none' };
    if (quote !== undefined) entry.quote = quote;
    if (note !== undefined) entry.note = note;
    const chatJson = jest.fn().mockResolvedValue({ fields: { a: entry } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', [A]);
    expect(chatJson).toHaveBeenCalledTimes(1);
    expect(r.a).toEqual(NONE);
  });

  it.each(BLANKS)('没要求的那一项是$title 同样都认：verbatim 的 note、normalized 与 inferred 的 quote', async ({ quote, note }) => {
    const withNote = { ...GOOD_A, ...(note !== undefined ? { note } : {}) };
    const withQuote = (entry: Record<string, unknown>) => ({ ...entry, ...(quote !== undefined ? { quote } : {}) });
    const chatJson = jest.fn().mockResolvedValue({ fields: {
      a: withNote,
      b: withQuote({ value: '乙', provenance: 'normalized', note: '按同一段落的立项年度补全年份' }),
      c: withQuote({ value: '丙', provenance: 'inferred', note: '原文缺年份，按同一段落的立项年度补' }),
      d: GOOD_D,
    } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', FOUR);
    expect(chatJson).toHaveBeenCalledTimes(1);
    expect(Object.values(r)).toEqual([
      GOOD_A,
      { value: '乙', provenance: 'normalized', note: '按同一段落的立项年度补全年份' },
      { value: '丙', provenance: 'inferred', note: '原文缺年份，按同一段落的立项年度补' },
      GOOD_D,
    ]);
  });

  const REQUIRED_MISSING = [
    { title: 'verbatim 的 quote 为空串', entry: { value: '甲', provenance: 'verbatim', quote: '' }, expected: 'provenance 为 verbatim 时必须同时给出非空 quote（含该值的原文片段）' },
    { title: 'verbatim 的 quote 为 null', entry: { value: '甲', provenance: 'verbatim', quote: null }, expected: 'provenance 为 verbatim 时必须同时给出非空 quote（含该值的原文片段）' },
    { title: 'verbatim 没有 quote', entry: { value: '甲', provenance: 'verbatim' }, expected: 'provenance 为 verbatim 时必须同时给出非空 quote（含该值的原文片段）' },
    { title: 'verbatim 的 quote 为纯空白', entry: { value: '甲', provenance: 'verbatim', quote: ' \n ' }, expected: 'provenance 为 verbatim 时必须同时给出非空 quote（含该值的原文片段）' },
    { title: 'normalized 的 note 为空串', entry: { value: '甲', provenance: 'normalized', note: '' }, expected: 'provenance 为 normalized 时必须给出 note（一句话说明归一方式）' },
    { title: 'normalized 的 note 为 null', entry: { value: '甲', provenance: 'normalized', quote: 'q', note: null }, expected: 'provenance 为 normalized 时必须给出 note（一句话说明归一方式）' },
    { title: 'inferred 没有 note', entry: { value: '甲', provenance: 'inferred' }, expected: 'provenance 为 inferred 时必须给出 note（一句话说明构建依据）' },
    { title: 'inferred 的 note 为纯空白', entry: { value: '甲', provenance: 'inferred', note: '　' }, expected: 'provenance 为 inferred 时必须给出 note（一句话说明构建依据）' },
  ];

  it.each(REQUIRED_MISSING)('必填项留空算没给（$title）：判错、触发自修复，二轮照旧则置 none', async ({ entry, expected }) => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { a: entry, b: GOOD_B } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', [A, FOUR[1]]);
    expect(chatJson).toHaveBeenCalledTimes(2);
    expect(userPromptOf(chatJson, 1)).toContain(`- a（甲）：${expected}`);
    // 问题清单只列出问题的字段
    expect(userPromptOf(chatJson, 1)).not.toContain('b（乙）：');
    expect(r.a).toEqual(NONE);
    expect(r.b).toEqual(GOOD_B);
  });

  it('模型自报未取到时顺带给的 quote/note 原样透出（它看到的原文线索留着）', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: {
      a: { value: null, provenance: 'none', quote: '原文只写「金额另行确定」', note: '未写明金额' },
    } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', [A]);
    expect(chatJson).toHaveBeenCalledTimes(1);
    expect(r.a).toEqual({ value: null, provenance: 'none', quote: '原文只写「金额另行确定」', note: '未写明金额' });
  });

  it('verbatim 带的 note、inferred 带的 quote（纠错时出错的原句）原样透出', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: {
      a: { value: '甲', provenance: 'verbatim', quote: 'q', note: '多余说明' },
      b: { value: '乙', provenance: 'inferred', quote: '原文写的是「106万元」', note: '同表合计对不上，按 1006 万元读' },
    } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', [A, FOUR[1]]);
    expect(r.a).toEqual({ value: '甲', provenance: 'verbatim', quote: 'q', note: '多余说明' });
    expect(r.b).toEqual({ value: '乙', provenance: 'inferred', quote: '原文写的是「106万元」', note: '同表合计对不上，按 1006 万元读' });
  });

  const VALUE_BLANKS = [
    { title: '空串', blank: '' },
    { title: '空格', blank: '   ' },
    { title: '换行', blank: '\n' },
  ];

  it.each(VALUE_BLANKS)('value 是$title：视同未取到，配 none 合法、不触发自修复；number 字段不会被当成 0', async ({ blank }) => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { initiationDate: { value: blank, provenance: 'none' }, budget: { value: blank, provenance: 'none' } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(chatJson).toHaveBeenCalledTimes(1);
    expect(r).toEqual({ initiationDate: NONE, budget: NONE });
    expect(r.budget.value).not.toBe('0');
  });

  it.each(VALUE_BLANKS)('value 是$title时配 verbatim：判错（留空只有 none 配得上），二轮照旧则置 none', async ({ blank }) => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { initiationDate: { value: blank, provenance: 'verbatim', quote: 'q' }, budget: { value: 1, provenance: 'verbatim', quote: 'q' } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(chatJson).toHaveBeenCalledTimes(2);
    expect(userPromptOf(chatJson, 1)).toContain('provenance 须填 "none"');
    expect(r.initiationDate).toEqual(NONE);
    expect(r.budget.value).toBe('1');
  });

  it.each(['normalized', 'inferred'])('value 为 null 配 %s 同样判错', async (provenance) => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { a: { value: null, provenance, note: '说明' } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', [A]);
    expect(chatJson).toHaveBeenCalledTimes(2);
    expect(userPromptOf(chatJson, 1)).toContain(`provenance 须填 "none"（收到 "${provenance}"）`);
    expect(r.a).toEqual(NONE);
  });

  it('没有 value 键同样算未取到：配 none 合法；配 verbatim 判错', async () => {
    const ok = jest.fn().mockResolvedValue({ fields: { a: { provenance: 'none' }, b: GOOD_B } });
    const r = await mk(ok).extractFieldsWithAi('正文', [A, FOUR[1]]);
    expect(ok).toHaveBeenCalledTimes(1);
    expect(r.a).toEqual(NONE);

    const bad = jest.fn().mockResolvedValue({ fields: { a: { provenance: 'verbatim', quote: 'q' }, b: GOOD_B } });
    const r2 = await mk(bad).extractFieldsWithAi('正文', [A, FOUR[1]]);
    expect(bad).toHaveBeenCalledTimes(2);
    expect(userPromptOf(bad, 1)).toContain('a（甲）：value 为 null 时 provenance 须填 "none"（收到 "verbatim"）');
    expect(r2.a).toEqual(NONE);
  });
});

describe('AiFieldExtractService：校验规则', () => {
  const DATE = { name: 'initiationDate', type: 'date' as const, label: '立项时间' };
  const NUMBER = { name: 'budget', type: 'number' as const, label: '采购预算价格（元）' };
  const TEXT = { name: 'projectOverview', type: 'text' as const, label: '项目概况' };
  const A = { name: 'a', type: 'string' as const, label: '甲' };

  const OVERVIEW_VALUE = '本项目为某某灌区节水改造工程，主要建设内容为渠道整治、闸站改造及信息化监测设施建设。';
  const LONG_QUOTE = '本项目主要建设内容为渠道整治、闸站改造及信息化监测设施建设，计划工期十二个月。'.repeat(25);

  it.each([
    { title: '一个字的片段', quote: '本' },
    { title: '不含完整值的片段', quote: '本项目主要建设内容为' },
    { title: '近千字的成段片段', quote: LONG_QUOTE },
  ])('quote 长度不作硬闸：$title 放行并原样透出', async ({ quote }) => {
    expect(LONG_QUOTE.length).toBeGreaterThan(900);
    const chatJson = jest.fn().mockResolvedValue({ fields: { projectOverview: { value: OVERVIEW_VALUE, provenance: 'verbatim', quote } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', [TEXT]);
    expect(chatJson).toHaveBeenCalledTimes(1);
    expect(r.projectOverview).toEqual({ value: OVERVIEW_VALUE, provenance: 'verbatim', quote });
  });

  it.each(['2026年7月25日', '2026年7月25日9:00', '2026年7月25日14:30', '2026-07-25', '2026/7/25', '2026.7.25', '2026-12-05 09:00'])('date 合法形态「%s」认，值原样透出', async (value) => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { initiationDate: { value, provenance: 'verbatim', quote: 'q' } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', [DATE]);
    expect(chatJson).toHaveBeenCalledTimes(1);
    expect(r.initiationDate).toEqual({ value, provenance: 'verbatim', quote: 'q' });
  });

  it.each([
    { title: '文字', value: '不是日期' },
    { title: '不带年份', value: '7月25日' },
    { title: '日在前', value: '25/07/2026' },
    { title: '中文数字', value: '二〇二六年七月二十五日' },
    { title: '凑不出年月日的数字串', value: '20261325' },
    { title: '占位词', value: '待定' },
  ])('date $title「$value」认不出年月日：判错，二轮照旧则置 none', async ({ value }) => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { initiationDate: { value, provenance: 'normalized', note: '统一日期写法' } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', [DATE]);
    expect(chatJson).toHaveBeenCalledTimes(2);
    expect(userPromptOf(chatJson, 1)).toContain(`initiationDate（立项时间）：date 类型的 value「${value}」里没有可解析的日期`);
    expect(r.initiationDate).toEqual(NONE);
  });

  it.each([
    { raw: 1200000, kind: '数字', expected: '1200000' },
    { raw: '1200000', kind: '字符串', expected: '1200000' },
    { raw: 120.5, kind: '数字', expected: '120.5' },
    { raw: '120.5', kind: '字符串', expected: '120.5' },
    { raw: ' 987 ', kind: '字符串', expected: '987' },
    { raw: -3.5, kind: '数字', expected: '-3.5' },
    { raw: '0', kind: '字符串', expected: '0' },
  ])('number：$kind $raw 收下并字符串化成「$expected」', async ({ raw, expected }) => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { budget: { value: raw, provenance: 'verbatim', quote: 'q' } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', [NUMBER]);
    expect(chatJson).toHaveBeenCalledTimes(1);
    expect(r.budget).toEqual({ value: expected, provenance: 'verbatim', quote: 'q' });
  });

  // 十六进制与二进制写法一并钉住：只拿 Number.isFinite(Number(…)) 判的话它们会被当成 16 与 3 放过去
  it.each([
    { title: '千分位', raw: '12,000' },
    { title: '带单位', raw: '120万元' },
    { title: '文字', raw: 'abc' },
    { title: '十六进制', raw: '0x10' },
    { title: '二进制', raw: '0b11' },
    { title: '布尔', raw: true },
    { title: '对象', raw: {} },
    { title: '数组', raw: [] },
    { title: '非有限数 NaN', raw: Number.NaN },
    { title: '非有限数 Infinity', raw: Infinity },
  ])('number：$title 判错后置 none', async ({ raw }) => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { budget: { value: raw, provenance: 'verbatim', quote: 'q' } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', [NUMBER]);
    expect(chatJson).toHaveBeenCalledTimes(2);
    expect(r.budget).toEqual(NONE);
  });

  it('number 判错时问题清单说清楚收到什么、要什么', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { budget: { value: '12,000', provenance: 'verbatim', quote: 'q' } } });
    await mk(chatJson).extractFieldsWithAi('正文', [NUMBER]);
    expect(userPromptOf(chatJson, 1)).toContain('number 类型的 value「12,000」不是数字（输出纯数字，不带千分位分隔符、单位或文字）');
  });

  it.each([
    { title: '缺键', entry: { value: '甲' } },
    { title: '数字', entry: { value: '甲', provenance: 1 } },
    { title: '值为 null 时缺键', entry: { value: null } },
  ])('provenance $title：判错，二轮照旧则置 none', async ({ entry }) => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { a: entry } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', [A]);
    expect(chatJson).toHaveBeenCalledTimes(2);
    expect(userPromptOf(chatJson, 1)).toContain('a（甲）：缺少 provenance');
    expect(r.a).toEqual(NONE);
  });

  it('provenance 不在白名单：判错，清单列出白名单四值', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { a: { value: '甲', provenance: 'magic', quote: 'q' } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', [A]);
    expect(chatJson).toHaveBeenCalledTimes(2);
    expect(userPromptOf(chatJson, 1)).toContain('a（甲）：provenance「magic」不在白名单（verbatim|normalized|inferred|none）');
    expect(r.a).toEqual(NONE);
  });

  it.each([
    { title: '布尔真', v: true, shape: 'boolean（true）' },
    { title: '布尔假', v: false, shape: 'boolean（false）' },
    { title: '对象', v: { text: '甲' }, shape: '对象' },
    { title: '数组', v: ['甲'], shape: '数组' },
    { title: '嵌套多一层的对象', v: { value: '甲', provenance: 'verbatim' }, shape: '对象' },
    { title: '超出有限范围的数（正无穷）', v: Infinity, shape: 'number（Infinity）' },
    { title: '超出有限范围的数（NaN）', v: Number.NaN, shape: 'number（NaN）' },
  ])('value 是$title：判错（字符串与有限数字之外的都不认）', async ({ v, shape }) => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { a: { value: v, provenance: 'verbatim', quote: 'q' } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', [A]);
    expect(chatJson).toHaveBeenCalledTimes(2);
    expect(userPromptOf(chatJson, 1)).toContain(`a（甲）：value 须为字符串或数字，收到的是${shape}`);
    expect(r.a).toEqual(NONE);
  });

  it('provenance 前后带空白也认', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { a: { value: '甲', provenance: ' verbatim ', quote: 'q' } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', [A]);
    expect(chatJson).toHaveBeenCalledTimes(1);
    expect(r.a).toEqual({ value: '甲', provenance: 'verbatim', quote: 'q' });
  });

  it('问题清单引用模型给的值时压掉换行、截到 40 字（喂给模型与进日志的都是一行）', async () => {
    const value = `立项\n时间待定，${'具体情况详见附件说明。'.repeat(6)}`;
    const shown = value.replace(/\s+/g, ' ').slice(0, 40);
    // 压掉空白后仍超过 40 字，截断才真的发生
    expect(value.replace(/\s+/g, ' ').length).toBeGreaterThan(60);
    const chatJson = jest.fn().mockResolvedValue({ fields: { initiationDate: { value, provenance: 'verbatim', quote: 'q' } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', [DATE]);
    expect(chatJson).toHaveBeenCalledTimes(2);
    const retryUser = userPromptOf(chatJson, 1);
    expect(retryUser).toContain(`date 类型的 value「${shown}…」里没有可解析的日期`);
    expect(retryUser).not.toContain('「立项\n');
    expect(r.initiationDate).toEqual(NONE);
  });

  it('value、quote、note 去首尾空白；成段 value 内部的换行保留', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { a: { value: '  第一条。\n第二条。  ', provenance: 'normalized', quote: '  q  ', note: ' 只调整标点 ' } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', [A]);
    expect(r.a).toEqual({ value: '第一条。\n第二条。', provenance: 'normalized', quote: 'q', note: '只调整标点' });
  });

  it('fields 里多出来的键（模型自己加的、按中文名写的）不透出也不算错', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: {
      initiationDate: { value: '2026年7月25日', provenance: 'verbatim', quote: 'q' },
      budget: { value: 1, provenance: 'verbatim', quote: 'q' },
      extra: { value: 'x', provenance: 'verbatim', quote: 'q' },
      立项时间: { value: 'x', provenance: 'bad', quote: 'q' },
      budget2: '随手写的',
    } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(chatJson).toHaveBeenCalledTimes(1);
    expect(Object.keys(r)).toEqual(['initiationDate', 'budget']);
  });
});

describe('AiFieldExtractService：自修复重试', () => {
  const GOOD_DATE = { value: '2026年7月25日', provenance: 'verbatim', quote: '立项时间：2026年7月25日' };
  const FIXED_BUDGET = { value: 12, provenance: 'verbatim', quote: '预算 12 元' };
  const FIXED_BUDGET_OUT = { value: '12', provenance: 'verbatim', quote: '预算 12 元' };
  /** verbatim 缺 quote：首轮过不了、补上 quote 就能过 */
  const BAD_BUDGET = { value: 12, provenance: 'verbatim' };

  it('自修复那次调用：system 与调用参数不变；user 为原文段 + 上一次输出 + 问题清单', async () => {
    const first = { fields: { initiationDate: { value: '不是日期', provenance: 'magic', quote: '' }, budget: { value: 12, provenance: 'verbatim' } } };
    const chatJson = jest.fn()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ fields: { initiationDate: GOOD_DATE, budget: FIXED_BUDGET } });
    const r = await mk(chatJson).extractFieldsWithAi('正文内容', SPECS, { context: '立项申请表' });
    expect(chatJson).toHaveBeenCalledTimes(2);
    const [s1, u1, t1, a1, b1, o1] = chatJson.mock.calls[0];
    const [s2, u2, t2, a2, b2, o2] = chatJson.mock.calls[1];
    expect(s2).toBe(s1);
    expect(t2).toBe(t1);
    expect(a2).toBe(a1);
    expect(b2).toBe(b1);
    expect(o2).toEqual(o1);
    expect(u2.startsWith(u1)).toBe(true);
    const tail = u2.slice(u1.length);
    expect(tail).toContain('上一次输出的问题');
    expect(tail).toContain('请修正后重新输出完整 json');
    expect(tail).toContain(JSON.stringify(first));
    // 问题清单逐字段写明哪里不对（字段名 + 中文名），同一字段的几个问题都在
    expect(tail).toContain('initiationDate（立项时间）：provenance「magic」不在白名单（verbatim|normalized|inferred|none）；date 类型的 value「不是日期」里没有可解析的日期');
    expect(tail).toContain('budget（采购预算价格（元））：provenance 为 verbatim 时必须同时给出非空 quote');
    // 修好的字段用二轮的结果
    expect(r.initiationDate).toEqual(GOOD_DATE);
    expect(r.budget).toEqual(FIXED_BUDGET_OUT);
  });

  it.each([
    { title: '漏掉', secondFields: { budget: FIXED_BUDGET } },
    { title: '改坏', secondFields: { initiationDate: { value: '不是日期', provenance: 'verbatim', quote: 'q' }, budget: FIXED_BUDGET } },
    { title: '换成另一个合法值', secondFields: { initiationDate: { value: '2026年8月1日', provenance: 'verbatim', quote: 'q' }, budget: FIXED_BUDGET } },
  ])('首轮已通过的字段在自修复后原样保留：二轮把它$title 都不影响', async ({ secondFields }) => {
    const chatJson = jest.fn()
      .mockResolvedValueOnce({ fields: { initiationDate: GOOD_DATE, budget: BAD_BUDGET } })
      .mockResolvedValueOnce({ fields: secondFields });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(chatJson).toHaveBeenCalledTimes(2);
    expect(r.initiationDate).toEqual(GOOD_DATE);
    expect(r.budget).toEqual(FIXED_BUDGET_OUT);
    expect(logs.warn).not.toHaveBeenCalled();
  });

  it('二轮改成合法的「未取到」也算修好：落的是模型自报的 none，不记校验不过', async () => {
    const chatJson = jest.fn()
      .mockResolvedValueOnce({ fields: { initiationDate: { value: '不是日期', provenance: 'verbatim', quote: 'q' }, budget: FIXED_BUDGET } })
      .mockResolvedValueOnce({ fields: { initiationDate: { value: null, provenance: 'none' }, budget: FIXED_BUDGET } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(r.initiationDate).toEqual(NONE);
    expect(r.budget.value).toBe('12');
    expect(logs.warn).not.toHaveBeenCalled();
    expect(logText()).toContain('未取到 1（模型自报 1：initiationDate）');
    expect(logText()).toContain('自修复重试 1 次');
  });

  it('首轮缺字段计为问题并触发自修复：二轮补上则采用', async () => {
    const inferred = { value: 5, provenance: 'inferred', note: '原文金额缺单位，按同表其他金额的单位推定' };
    const chatJson = jest.fn()
      .mockResolvedValueOnce({ fields: { initiationDate: GOOD_DATE } })
      .mockResolvedValueOnce({ fields: { initiationDate: GOOD_DATE, budget: inferred } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(chatJson).toHaveBeenCalledTimes(2);
    expect(userPromptOf(chatJson, 1)).toContain('budget（采购预算价格（元））：没有出现在 fields 里');
    // 问题清单只列首轮有问题的字段
    expect(userPromptOf(chatJson, 1)).not.toContain('initiationDate（立项时间）：');
    expect(r.initiationDate).toEqual(GOOD_DATE);
    expect(r.budget).toEqual({ value: '5', provenance: 'inferred', note: '原文金额缺单位，按同表其他金额的单位推定' });
  });

  it('二轮仍缺的字段置 none', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { initiationDate: GOOD_DATE } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(chatJson).toHaveBeenCalledTimes(2);
    expect(r).toEqual({ initiationDate: GOOD_DATE, budget: NONE });
  });

  it.each([
    { title: '空值 null', reply: null },
    { title: '未定义', reply: undefined },
    { title: '一段文字', reply: '一段文字' },
    { title: '数组', reply: [] },
    { title: '没有 fields', reply: { wrongKey: 1 } },
    { title: 'fields 为 null', reply: { fields: null } },
    { title: 'fields 是数组', reply: { fields: [] } },
    { title: 'fields 是字符串', reply: { fields: 'x' } },
  ])('返回整体形状不对（$title）：判错重试一次，仍不对则全部置 none，不抛', async ({ reply }) => {
    const chatJson = jest.fn().mockResolvedValue(reply);
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(chatJson).toHaveBeenCalledTimes(2);
    expect(userPromptOf(chatJson, 1)).toContain('initiationDate（立项时间）：输出里没有 fields 对象');
    expect(r).toEqual({ initiationDate: NONE, budget: NONE });
  });

  it('字段被拍平成字符串：判错，问题清单说要对象', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { initiationDate: '2026年7月25日', budget: '1200000' } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(chatJson).toHaveBeenCalledTimes(2);
    expect(userPromptOf(chatJson, 1)).toContain('initiationDate（立项时间）：须为对象 {"value":…,"provenance":…}，收到的是字符串「2026年7月25日」');
    expect(r).toEqual({ initiationDate: NONE, budget: NONE });
  });

  it('键名整体写错（拍平成点路径、写成中文名）：判错，清单逐个字段列出', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { 'fields.initiationDate.value': '2026年7月25日', 立项时间: { value: '2026年7月25日', provenance: 'verbatim', quote: 'q' } } });
    await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(chatJson).toHaveBeenCalledTimes(2);
    const tail = userPromptOf(chatJson, 1);
    expect(tail).toContain('initiationDate（立项时间）：没有出现在 fields 里');
    expect(tail).toContain('budget（采购预算价格（元））：没有出现在 fields 里');
  });

  it('首轮整体拍平、二轮按结构重给：采用二轮', async () => {
    const chatJson = jest.fn()
      .mockResolvedValueOnce({ 'fields.initiationDate.value': '2026年7月25日' })
      .mockResolvedValueOnce({ fields: { initiationDate: GOOD_DATE, budget: FIXED_BUDGET } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(chatJson).toHaveBeenCalledTimes(2);
    expect(r).toEqual({ initiationDate: GOOD_DATE, budget: FIXED_BUDGET_OUT });
  });

  it('自修复那次调用抛错：不抛出，首轮已通过的字段保留、有问题的字段置 none', async () => {
    const chatJson = jest.fn()
      .mockResolvedValueOnce({ fields: { initiationDate: GOOD_DATE, budget: BAD_BUDGET } })
      .mockRejectedValueOnce(new Error('repair down'));
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(chatJson).toHaveBeenCalledTimes(2);
    expect(r.initiationDate).toEqual(GOOD_DATE);
    expect(r.budget).toEqual(NONE);
    expect(logs.warn).toHaveBeenCalledTimes(1);
    expect(warnText()).toContain('自修复重试调用失败（repair down），首轮有问题的字段置未取到：budget（采购预算价格（元））：provenance 为 verbatim 时必须同时给出非空 quote');
    // 原始错误的堆栈跟着告警走（第二条参数）
    expect(String(logs.warn.mock.calls[0][1])).toContain('repair down');
    expect(logText()).toContain('未取到 1（校验不过 1：budget）');
  });

  it('告警里列的是二轮仍不过的问题，不是首轮的', async () => {
    const chatJson = jest.fn()
      .mockResolvedValueOnce({ fields: { initiationDate: { value: '不是日期', provenance: 'magic', quote: '' }, budget: FIXED_BUDGET } })
      .mockResolvedValueOnce({ fields: { initiationDate: { value: null, provenance: 'verbatim', quote: '' }, budget: FIXED_BUDGET } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(r.initiationDate).toEqual(NONE);
    expect(r.budget).toEqual(FIXED_BUDGET_OUT);
    expect(warnText()).toContain('两轮校验不过，置未取到：initiationDate（立项时间）：value 为 null 时 provenance 须填 "none"（收到 "verbatim"）');
    expect(warnText()).not.toContain('magic');
  });

  it('LLM 抛错后不再自修复：只调一次', async () => {
    const chatJson = jest.fn().mockRejectedValue(new Error('down'));
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(chatJson).toHaveBeenCalledTimes(1);
    expect(r).toEqual({ initiationDate: NONE, budget: NONE });
  });

  it('上一次输出无法序列化（循环引用）时自修复照常进行，不抛', async () => {
    const circular: Record<string, unknown> = { fields: {} };
    circular.self = circular;
    const chatJson = jest.fn()
      .mockResolvedValueOnce(circular)
      .mockResolvedValueOnce({ fields: { initiationDate: GOOD_DATE, budget: FIXED_BUDGET } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(chatJson).toHaveBeenCalledTimes(2);
    expect(userPromptOf(chatJson, 1)).toContain('上一次输出的 json：\n[object Object]\n上一次输出的问题：');
    expect(r).toEqual({ initiationDate: GOOD_DATE, budget: FIXED_BUDGET_OUT });
  });
});

describe('AiFieldExtractService：提示词与调用参数', () => {
  const VALID = { fields: { initiationDate: { value: '2026-07-25', provenance: 'verbatim', quote: 'q' }, budget: { value: 1, provenance: 'verbatim', quote: 'q' } } };

  it('首轮：system 含构建授权规则与字段规格，user 含上下文与正文；温度 0.1，默认超时 60 秒、重试 1 次', async () => {
    const chatJson = jest.fn().mockResolvedValue(VALID);
    await mk(chatJson).extractFieldsWithAi('正文 $& $$ $`', SPECS, { context: '立项申请表' });
    const [system, user, temperature, signal, seed, callOpts] = chatJson.mock.calls[0];
    expect(system).toContain(CONSTRUCTION_RULE);
    expect(system).toContain('initiationDate（立项时间，类型 date）');
    expect(system).toContain('budget（采购预算价格（元），类型 number）');
    expect(user).toContain('文档上下文：立项申请表');
    expect(user).toContain('文档全文：\n正文 $& $$ $`');
    expect(temperature).toBe(0.1);
    expect(signal).toBeUndefined();
    expect(seed).toBeUndefined();
    expect(callOpts).toEqual({ timeoutMs: 60_000, retries: 1 });
  });

  it('自定义超时与输出预算透传；不带上下文时 user 段只有正文', async () => {
    const chatJson = jest.fn().mockResolvedValue(VALID);
    await mk(chatJson).extractFieldsWithAi('正文', SPECS, { timeoutMs: 120_000, maxTokens: 8192 });
    expect(chatJson.mock.calls[0][5]).toEqual({ timeoutMs: 120_000, maxTokens: 8192, retries: 1 });
    expect(userPromptOf(chatJson)).not.toContain('文档上下文');
  });

  it('没有字段规格时不调模型，返回空对象', async () => {
    const chatJson = jest.fn();
    await expect(mk(chatJson).extractFieldsWithAi('正文', [])).resolves.toEqual({});
    expect(chatJson).not.toHaveBeenCalled();
  });

  it.each([
    { title: '空串', text: '' },
    { title: '纯空白', text: '   \n ' },
  ])('正文是$title：不调模型，全部字段置 none', async ({ text }) => {
    const chatJson = jest.fn();
    const r = await mk(chatJson).extractFieldsWithAi(text, SPECS);
    expect(chatJson).not.toHaveBeenCalled();
    expect(r).toEqual({ initiationDate: NONE, budget: NONE });
    expect(logText()).toContain('正文为空');
  });
});

describe('AiFieldExtractService：日志与装配', () => {
  it('每次调用打一行汇总：含提示词版本、模型名与按出处的字段统计', async () => {
    const specs = [
      ...SPECS,
      { name: 'overview', type: 'text' as const, label: '项目概况' },
      { name: 'method', type: 'string' as const, label: '拟采购方式' },
    ];
    const chatJson = jest.fn().mockResolvedValue({ fields: {
      initiationDate: { value: '2026年7月25日', provenance: 'verbatim', quote: 'q' },
      budget: { value: '1000000', provenance: 'normalized', note: '原文「一百万元」写成数字' },
      overview: { value: '一段话', provenance: 'inferred', note: '原文缺年份' },
      method: { value: null, provenance: 'none' },
    } });
    const svc = new AiFieldExtractService({ chatJson, getModel: () => 'test-model' } as any);
    await svc.extractFieldsWithAi('正文', specs);
    expect(logs.log).toHaveBeenCalledTimes(1);
    const line = logText();
    expect(line).toContain(`提示词版本 ${EXTRACTION_PROMPT_VERSION}`);
    expect(line).toContain('模型 test-model');
    expect(line).toContain('4 个字段');
    expect(line).toContain('逐字摘录 1');
    expect(line).toContain('归一 1');
    expect(line).toContain('构建 1');
    expect(line).toContain('未取到 1（模型自报 1：method）');
    expect(line).toContain('自修复重试 0 次');
  });

  it('汇总行逐项计数对得上：两个字段都是逐字摘录时不出现未取到的来源', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: {
      initiationDate: { value: '2026年7月25日', provenance: 'verbatim', quote: 'q' },
      budget: { value: 1, provenance: 'verbatim', quote: 'q' },
    } });
    await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    const line = logText();
    expect(line).toContain('逐字摘录 2、归一 0、构建 0、未取到 0；');
  });

  it('取不到模型名（未配置）时汇总行照打', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { initiationDate: { value: null, provenance: 'none' }, budget: { value: null, provenance: 'none' } } });
    await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(logText()).toContain('模型 未配置');
  });

  it('汇总行记的是这次调用的耗时', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValueOnce(1_000_000).mockReturnValueOnce(1_000_007);
    try {
      const chatJson = jest.fn().mockResolvedValue({ fields: { initiationDate: { value: null, provenance: 'none' }, budget: { value: 1, provenance: 'verbatim', quote: 'q' } } });
      await mk(chatJson).extractFieldsWithAi('正文', SPECS);
      expect(logText()).toContain('耗时 7 毫秒');
    } finally {
      now.mockRestore();
    }
  });

  it('模型自报未取到只进汇总行：不记校验不过、不记告警', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { initiationDate: { value: null, provenance: 'none' }, budget: { value: 1, provenance: 'verbatim', quote: 'q' } } });
    await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(logs.warn).not.toHaveBeenCalled();
    expect(logText()).toContain('未取到 1（模型自报 1：initiationDate）');
    expect(logText()).not.toContain('校验不过');
  });

  it('两轮校验不过置 none：记一行告警列出字段与问题清单；汇总行计入校验不过与重试次数', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { initiationDate: { value: '2026年7月25日', provenance: 'verbatim' }, budget: { value: 1, provenance: 'normalized' } } });
    await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(logs.warn).toHaveBeenCalledTimes(1);
    const warn = warnText();
    expect(warn).toContain('两轮校验不过');
    expect(warn).toContain('initiationDate（立项时间）：provenance 为 verbatim 时必须同时给出非空 quote');
    expect(warn).toContain('budget（采购预算价格（元））：provenance 为 normalized 时必须给出 note');
    const line = logText();
    expect(line).toContain('未取到 2（校验不过 2：initiationDate、budget）');
    expect(line).toContain('自修复重试 1 次');
    expect(line).toContain(`提示词版本 ${EXTRACTION_PROMPT_VERSION}`);
  });

  it('自修复那次调用抛错：告警说明是调用失败，带首轮的问题清单与原因', async () => {
    const chatJson = jest.fn()
      .mockResolvedValueOnce({ fields: { initiationDate: { value: '不是日期', provenance: 'verbatim', quote: 'q' }, budget: { value: 1, provenance: 'verbatim', quote: 'q' } } })
      .mockRejectedValueOnce(new Error('repair down'));
    await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(logs.warn).toHaveBeenCalledTimes(1);
    expect(warnText()).toContain('自修复重试调用失败（repair down），首轮有问题的字段置未取到：initiationDate（立项时间）：');
  });

  it('模型调用失败：记一行告警带原因；汇总行记全部字段未取到、来源是调用失败', async () => {
    const chatJson = jest.fn().mockRejectedValue(new Error('down'));
    await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(logs.warn).toHaveBeenCalledTimes(1);
    expect(warnText()).toContain('模型调用失败');
    expect(warnText()).toContain('down');
    // 原始错误的堆栈跟着告警走（第二条参数）
    expect(String(logs.warn.mock.calls[0][1])).toContain('down');
    const line = logText();
    expect(line).toContain('未取到 2（模型调用失败 2）');
    expect(line).not.toContain('模型自报');
    expect(line).not.toContain('校验不过');
    expect(line).toContain(`提示词版本 ${EXTRACTION_PROMPT_VERSION}`);
  });

  it('登记在 ProjectManagementModule 的 providers 里（漏登记不报错，注入时才解析失败）', () => {
    const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, ProjectManagementModule) as unknown[];
    expect(providers).toContain(AiFieldExtractService);
  });

  it('构造注入按类型解析到 LlmService', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { a: { value: '甲', provenance: 'verbatim', quote: 'q' } } });
    const moduleRef = await Test.createTestingModule({
      providers: [AiFieldExtractService, { provide: LlmService, useValue: { chatJson } }],
    }).compile();
    try {
      await expect(moduleRef.get(AiFieldExtractService).extractFieldsWithAi('正文', [{ name: 'a', type: 'string', label: '甲' }]))
        .resolves.toEqual({ a: { value: '甲', provenance: 'verbatim', quote: 'q' } });
    } finally {
      await moduleRef.close();
    }
  });
});
