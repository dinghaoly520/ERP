import { readFileSync } from 'node:fs';
import { join } from 'node:path';
// 接口侧读源码去注释单份：apps/api/test/helpers/strip-comments
import { stripComments } from '../../test/helpers/strip-comments';

const DIR = join(__dirname);
const read = (p: string) => stripComments(readFileSync(join(DIR, p), 'utf8'));

/** 2026-12-29 用户裁定：PMI 提取链路不允许纯正则。被删函数清单——出现即红（防复活）。 */
const BANNED = [
  'extractBiddingUnitsFromText', 'extractAwardedSupplierFromText', 'extractAwardedSupplierFromAwardTable',
  'extractAwardedSupplierFromContract', 'extractContractNumberFromText', 'extractContractAmountFromText',
  'extractExpertInfoFromText', 'extractProjectOverviewFromText', 'extractInitiationFieldsFromText', 'extractBidOpeningTimeFromText',
];

describe('PMI 无纯正则提取（2026-12-29 spec §3.2 绊线）', () => {
  it('模块源码不再出现被删提取函数', () => {
    const sources = ['project-management.service.ts', 'docx/field-extractor.ts'].map(read).join('\n');
    for (const name of BANNED) expect(sources.includes(name)).toBe(false);
  });
  it('长度闸保留', () => {
    expect(read('docx/field-extractor.ts').includes('capOverviewLength')).toBe(true);
  });
});
