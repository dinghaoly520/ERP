import { CONSTRUCTION_RULE, extractFieldsPrompt, FACT_PRESERVATION_RULE, EXTRACTION_PROMPT_VERSION } from './extraction.prompt';
import { QUALIFICATION_CLAUSE_PROMPT_VERSION } from './qualification-clauses.prompt';

describe('PMI 提取提示词（2026-12-29 AI 权威化 spec）', () => {
  const specs = [
    { name: 'bidOpeningTime', type: 'date' as const, label: '开标时间', hint: '字段名可能是开标时间/递交和谈判时间/投标截止时间等' },
    { name: 'projectOverview', type: 'text' as const, label: '项目概况', hint: '限采买标的与范围，排除条款性套话' },
  ];
  it('构建授权规则在列：原文缺失/有错时允许依上下文构建，禁止照抄明显错误值', () => {
    expect(CONSTRUCTION_RULE).toContain('依据上下文推理构建最可能值');
    expect(CONSTRUCTION_RULE).toContain('禁止照抄明显错误的原文值');
    expect(CONSTRUCTION_RULE).toContain('无从判断时该字段输出 null');
  });
  it('quote 的长度要求对成段字段可满足（一般 15-50 字，成段字段给出处片段）', () => {
    expect(CONSTRUCTION_RULE).toContain('连续原文片段，一般 15-50 字；成段字段给含该值出处的片段即可');
    expect(CONSTRUCTION_RULE).not.toContain('原文连续片段 15-50 字');
  });
  it('归一与构建划清界线：值在原文中完整可见才标 normalized，缺年份等需推理的标 inferred', () => {
    expect(CONSTRUCTION_RULE).toContain('值在原文中完整可见、仅格式需换算/补全时（如「2026.7.25 下午两点」→「2026年7月25日14:00」），输出规范值（provenance=normalized');
    expect(CONSTRUCTION_RULE).toContain('日期缺年份等）时，依据上下文推理构建最可能值（provenance=inferred');
  });
  it('类型说明齐全：string 与 text 有说明，date 三种形态都算合法', () => {
    const system = extractFieldsPrompt(specs).system;
    expect(system).toContain('string=名称/短语；text=成段摘要；date 可为 YYYY年M月D日、YYYY年M月D日H:MM 或 YYYY-MM-DD');
    expect(system).not.toContain('date 时输出「YYYY年M月D日H:MM」或「YYYY-MM-DD」');
  });
  it('输出契约含 value/provenance 三值/quote/note', () => {
    const p = extractFieldsPrompt(specs);
    const joined = p.system + p.user('X');
    expect(joined).toContain('"provenance"');
    expect(joined).toContain('verbatim');
    expect(joined).toContain('normalized');
    expect(joined).toContain('inferred');
    expect(joined).toContain('"quote"');
    expect(joined).toContain('"note"');
  });
  it('空值约定进契约：value 为 null 时 provenance 固定填 none', () => {
    const p = extractFieldsPrompt(specs);
    const joined = p.system + p.user('X');
    expect(joined).toContain('value 为 null 时 provenance 固定填 "none"');
  });
  it('字段规格进提示词（名称/类型/要点），上下文进 user 段', () => {
    const p = extractFieldsPrompt(specs, { context: '本文件为定标审批表' });
    expect(p.system).toContain('开标时间');
    expect(p.system).toContain('bidOpeningTime');
    expect(p.user('正文…')).toContain('定标审批表');
    expect(p.user('正文…')).toContain('正文…');
  });
  it('规则段与字段规格确实组进提示词', () => {
    const system = extractFieldsPrompt(specs).system;
    expect(system).toContain(CONSTRUCTION_RULE);
    expect(system).toContain('类型 date');
    expect(system).toContain('要点：字段名可能是');
    expect(system).toContain('"value"');
    expect(system).toContain('"provenance":"verbatim|normalized|inferred"');
    expect(system).toContain('字段类型为 number 时 value 输出数字');
    expect(system).toContain('全部字段都要出现在 fields 里');
  });
  it('字段规格的 hint 组进 system 段（不带 hint 的字段不出要点）', () => {
    const hint = '限采买标的与范围，排除条款性套话';
    const base = { name: 'projectOverview', type: 'text' as const, label: '项目概况' };
    expect(extractFieldsPrompt([{ ...base, hint }]).system).toContain(`要点：${hint}`);
    expect(extractFieldsPrompt([base]).system).not.toContain('要点：');
  });
  it('事实保全规则段与 common.prompt 是同一份', () => {
    expect(FACT_PRESERVATION_RULE).toBe(jest.requireActual<typeof import('./common.prompt')>('./common.prompt').FACT_PRESERVATION_RULE);
  });
  it('事实保全规则段独立导出（改写面共用）', () => {
    expect(FACT_PRESERVATION_RULE).toContain('保留原文全部数字');
    expect(FACT_PRESERVATION_RULE).toContain('不得新增原文没有的事实');
  });
  it('版本哈希先例同款（8 位 hex，内容变则变）', () => {
    expect(EXTRACTION_PROMPT_VERSION).toMatch(/^pmi-extract-[0-9a-f]{8}$/);
    expect(QUALIFICATION_CLAUSE_PROMPT_VERSION).toBeTruthy(); // 先例仍在（防误删）
  });
});
