import { classifyByDict } from './question-router';

describe('classifyByDict 词典分型（2026-12-29 五层约束 L0）', () => {
  it.each([
    ['现在系统里有多少个供应商', 'data'],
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

  it.each([
    ['介绍一下这个平台'],
    ['今天心情不错'],
    [''],
  ])('边缘问题 %j → null（进 LLM 慢路径）', (q) => {
    expect(classifyByDict(q)).toBeNull();
  });
});
