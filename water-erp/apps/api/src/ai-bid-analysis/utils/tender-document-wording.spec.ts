// apps/api/src/ai-bid-analysis/utils/tender-document-wording.spec.ts
import { tenderDocumentLabel } from '@water-erp/shared';
import { tenderIntegrityFailure, tenderStages } from './tender-document-wording';

describe('条款提取各步的名字按采购方式取词（2026-12-16 术语终审）', () => {
  it('法定招标方式 → 招标文件／招标条款', () => {
    expect(tenderStages({ procurementMethod: '邀请招标' })).toEqual({ read: '读取招标文件', extract: '提取招标条款' });
    expect(tenderStages({ procurementMethod: '公开招标' })).toEqual({ read: '读取招标文件', extract: '提取招标条款' });
  });

  it('非招标方式 → 采购文件／采购条款', () => {
    for (const m of ['谈判采购', '询比采购', '竞价采购', '直接采购', '竞争性谈判']) {
      expect(tenderStages({ procurementMethod: m })).toEqual({ read: '读取采购文件', extract: '提取采购条款' });
    }
  });

  it('项目在而采购方式为空或认不出 → 按共享包默认取「采购文件」', () => {
    expect(tenderStages({ procurementMethod: null })).toEqual({ read: '读取采购文件', extract: '提取采购条款' });
    expect(tenderStages({ procurementMethod: '' })).toEqual({ read: '读取采购文件', extract: '提取采购条款' });
  });

  it('拿不到项目 → 不带称谓', () => {
    const plain = { read: '读取项目文件', extract: '提取文件条款' };
    expect(tenderStages(null)).toEqual(plain);
    expect(tenderStages(undefined)).toEqual(plain);
  });

  it('完整性校验失败的原因同样按方式取词，拿不到项目时说「文件」', () => {
    expect(tenderIntegrityFailure({ procurementMethod: '邀请招标' }).message).toBe('招标文件完整性校验失败：SHA-256 不匹配');
    expect(tenderIntegrityFailure({ procurementMethod: '询比采购' }).message).toBe('采购文件完整性校验失败：SHA-256 不匹配');
    expect(tenderIntegrityFailure(null).message).toBe('文件完整性校验失败：SHA-256 不匹配');
  });

  it('称谓与共享包的 tenderDocumentLabel 同源——词表改了这里跟着变', () => {
    for (const m of ['邀请招标', '谈判采购', '', '没见过的方式']) {
      const doc = tenderDocumentLabel(m);
      expect(tenderStages({ procurementMethod: m })).toEqual({ read: `读取${doc}`, extract: `提取${doc.slice(0, -2)}条款` });
      expect(tenderIntegrityFailure({ procurementMethod: m }).message).toBe(`${doc}完整性校验失败：SHA-256 不匹配`);
    }
  });
});
