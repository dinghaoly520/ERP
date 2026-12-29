import { classifyByDict } from './question-router';

describe('classifyByDict 词典分型（2026-12-29 五层约束 L0）', () => {
  it.each([
    ['现在系统里有多少个供应商', 'data'],
    ['现在有多少供应商在库', 'data'],
    ['采购项目数量统计', 'data'],
    ['专家按专业分布情况', 'data'],
    ['近半年成交额趋势', 'data'],
    ['在办项目清单给我看下', 'data'],
    ['采购经办人怎么发布公告', 'operation'],
    ['在哪里绑定CA U盾', 'operation'],
    ['平板配对的步骤', 'operation'],
    ['谈判采购的流程如何办理', 'operation'],
    ['什么是流标', 'concept'],
    ['询比和竞价的区别', 'concept'],
    ['什么是模板', 'concept'],
    ['帮我写一份中标通知', 'writing'],
    ['起草一个邀请函模板', 'writing'],
    ['你好', 'chat'],
    ['谢谢啦', 'chat'],
  ])('%s → %s', (q, expected) => {
    expect(classifyByDict(q)).toBe(expected);
  });

  it('冲突时 operation 优先于 data（怎么+几个共现=操作问）', () => {
    expect(classifyByDict('发布公告要几个步骤怎么操作')).toBe('operation');
  });

  it('data 与 concept 共现取更特定（concept）', () => {
    expect(classifyByDict('流标是什么意思，一般多少家会流标')).toBe('concept');
  });

  /* ── 终审 I1：data 须与业务实体名词共现；「多少/几 + 时间单位」按参数问 ── */
  it.each([
    '投标截止是开标前多少分钟',
    '公示期一般是多少天',
    '延期多少天算自动放弃',
  ])('参数/规则问 %j → 非 data（多少/几+时间单位交 LLM 慢路径，不灌概览）', (q) => {
    expect(classifyByDict(q)).not.toBe('data');
  });

  it('「多少/几 + 时间单位」即便带业务实体也不定型', () => {
    expect(classifyByDict('投标截止是开标前多少分钟')).toBeNull();
    expect(classifyByDict('几个工作日内办结')).toBeNull();
  });

  it('data 词典词无业务实体共现 → 不定型（「一共多少个」判不出在问什么）', () => {
    expect(classifyByDict('一共多少个')).toBeNull();
    expect(classifyByDict('现在有哪些')).toBeNull();
  });

  /* ── 终审 M3：特异性序 concept > writing ── */
  it('concept 与 writing 共现取 concept（什么是模板）', () => {
    expect(classifyByDict('什么是模板')).toBe('concept');
  });

  it.each([
    ['介绍一下这个平台'],
    ['今天心情不错'],
    [''],
  ])('边缘问题 %j → null（进 LLM 慢路径）', (q) => {
    expect(classifyByDict(q)).toBeNull();
  });
});
