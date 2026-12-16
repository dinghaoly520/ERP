import { aiAnalysisReportTitle } from './report-title';

describe('aiAnalysisReportTitle — AI 分析报告标题按采购方式取词', () => {
  it('法定招标方式 → 标书分析报告', () => {
    expect(aiAnalysisReportTitle('公开招标')).toBe('标书分析报告');
    expect(aiAnalysisReportTitle('邀请招标')).toBe('标书分析报告');
  });
  it('非招标方式 → 响应文件分析报告', () => {
    for (const m of ['谈判采购', '询比采购', '竞价采购', '直接采购']) expect(aiAnalysisReportTitle(m)).toBe('响应文件分析报告');
  });
  it('拿不到采购方式 → 投递文件分析报告（通称）；界面口径不出现「投标文件」', () => {
    for (const m of ['', null, undefined]) expect(aiAnalysisReportTitle(m)).toBe('投递文件分析报告');
  });
});
