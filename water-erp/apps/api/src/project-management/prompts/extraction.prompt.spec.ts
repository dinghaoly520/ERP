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
  it('事实保全规则段独立导出（改写面共用）', () => {
    expect(FACT_PRESERVATION_RULE).toContain('保留原文全部数字');
    expect(FACT_PRESERVATION_RULE).toContain('不得新增原文没有的事实');
  });
  it('版本哈希先例同款（8 位 hex，内容变则变）', () => {
    expect(EXTRACTION_PROMPT_VERSION).toMatch(/^pmi-extract-[0-9a-f]{8}$/);
    expect(QUALIFICATION_CLAUSE_PROMPT_VERSION).toBeTruthy(); // 先例仍在（防误删）
  });
});
