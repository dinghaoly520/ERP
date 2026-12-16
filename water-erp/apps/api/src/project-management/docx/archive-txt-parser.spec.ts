import { parseArchiveTxt } from './archive-txt-parser';

/**
 * 归档 TXT 的键名（2026-12-16 术语基线）：写入端改叫「投标人／中标人」，存量归档 TXT 仍是「投标单位／中标单位」——
 * 解析端两套都认，映射到前后端约定的接口键（extractedInfo 的键名不动）。
 */
const txt = (bidderKey: string, winnerKey: string) => [
  '【项目基本信息】',
  '  项目名称：测试项目',
  `  ${bidderKey}：共 2 家单位`,
  '    甲公司',
  '    乙公司',
  `  ${winnerKey}：甲公司`,
  '',
].join('\n');

describe('parseArchiveTxt — 投标人／中标人两套键', () => {
  it('新键（投标人／中标人）解析到接口键 投标单位／中标单位，多行名单照旧拼接', () => {
    const r = parseArchiveTxt(txt('投标人', '中标人'));
    expect(r.basicInfo['投标单位']).toBe('甲公司\n乙公司');
    expect(r.basicInfo['中标单位']).toBe('甲公司');
    expect(r.extractedInfo['投标单位']).toBe('甲公司\n乙公司');
    expect(r.extractedInfo['中标单位']).toBe('甲公司');
    expect(r.basicInfo['投标人']).toBeUndefined();
  });

  it('存量归档 TXT 的旧键（投标单位／中标单位）仍能解析，结果相同', () => {
    const r = parseArchiveTxt(txt('投标单位', '中标单位'));
    expect(r.basicInfo['投标单位']).toBe('甲公司\n乙公司');
    expect(r.basicInfo['中标单位']).toBe('甲公司');
  });
});
