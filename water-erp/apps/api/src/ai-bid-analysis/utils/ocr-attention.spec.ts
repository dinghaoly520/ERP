// apps/api/src/ai-bid-analysis/utils/ocr-attention.spec.ts
import {
  ATTENTION_GUIDE,
  DOC_LABELS,
  attentionPageNote,
  buildOcrAttention,
  collectAttentionPages,
  mergeBidderOcrProvenance,
  nextBidderOcrProvenance,
  readBidderOcrProvenance,
} from './ocr-attention';
import type { TenderPage } from '../types';

describe('attentionPageNote：页标记 → 中文说明', () => {
  it('local_multipass → 本机识别，可能不完整', () => {
    expect(attentionPageNote('local_multipass')).toBe('本机识别，可能不完整');
  });
  it('strips_red → 识别时去掉了红章，红章处的文字没有识别', () => {
    expect(attentionPageNote('strips_red')).toBe('识别时去掉了红章，红章处的文字没有识别');
  });
  it('trim → 只识别出一部分', () => {
    expect(attentionPageNote('trim')).toBe('只识别出一部分');
  });
  it('未知或缺失补救方式 → 识别可能不完整', () => {
    expect(attentionPageNote('something_new')).toBe('识别可能不完整');
    expect(attentionPageNote(undefined)).toBe('识别可能不完整');
  });
  it('文档名与引导语为固定中文写法', () => {
    expect(DOC_LABELS).toEqual({ tender: '采购文件', technical: '技术标', business: '商务标' });
    expect(ATTENTION_GUIDE).toBe('请对照原件核对');
  });
});

describe('collectAttentionPages：只收 attention=true 的页', () => {
  it('只收 attention=true 的页，按页码升序', () => {
    const pages: TenderPage[] = [
      { page: 10, text: '', engine: 'local', remediation: 'local_multipass', attention: true },
      { page: 1, text: '', engine: 'deepseek' },
      { page: 3, text: '', engine: 'deepseek', remediation: 'strips_red', attention: true },
      { page: 4, text: '' },
    ];
    expect(collectAttentionPages(pages)).toEqual([
      { page: 3, remediation: 'strips_red' },
      { page: 10, remediation: 'local_multipass' },
    ]);
  });

  it('走过补救但不要求对照原件的页不收（upright/strips）', () => {
    const pages: TenderPage[] = [
      { page: 1, text: '', engine: 'deepseek', remediation: 'upright' },
      { page: 2, text: '', engine: 'deepseek', remediation: 'strips' },
    ];
    expect(collectAttentionPages(pages)).toEqual([]);
  });

  it('非数组或空数组返回空数组', () => {
    expect(collectAttentionPages(null)).toEqual([]);
    expect(collectAttentionPages(undefined)).toEqual([]);
    expect(collectAttentionPages([])).toEqual([]);
  });
});

describe('mergeBidderOcrProvenance / readBidderOcrProvenance', () => {
  it('保留原有 aiProvenance 键与其他投标人记录，只覆盖本家', () => {
    const existing = {
      model: 'deepseek-v4-flash',
      ocr: {
        bidders: {
          r1: { technical: [{ page: 5, remediation: 'trim' }], business: [] },
        },
      },
    };
    const next = mergeBidderOcrProvenance(existing, 'r2', {
      technical: [{ page: 13, remediation: 'strips_red' }],
      business: [{ page: 2, remediation: 'local_multipass' }],
    });
    expect(next).toEqual({
      model: 'deepseek-v4-flash',
      ocr: {
        bidders: {
          r1: { technical: [{ page: 5, remediation: 'trim' }], business: [] },
          r2: {
            technical: [{ page: 13, remediation: 'strips_red' }],
            business: [{ page: 2, remediation: 'local_multipass' }],
          },
        },
      },
    });
  });

  it('本家重跑后无标记时覆盖为空数组，不残留旧记录', () => {
    const existing = {
      ocr: {
        bidders: {
          r1: { technical: [{ page: 5, remediation: 'trim' }], business: [] },
        },
      },
    };
    const next = mergeBidderOcrProvenance(existing, 'r1', { technical: [], business: [] });
    expect(readBidderOcrProvenance(next, 'r1')).toEqual({ technical: [], business: [] });
  });

  it('读取不存在或损坏的 provenance 时返回 null', () => {
    expect(readBidderOcrProvenance(null, 'r1')).toBeNull();
    expect(readBidderOcrProvenance({}, 'r1')).toBeNull();
    expect(readBidderOcrProvenance({ ocr: { bidders: 'bad' } }, 'r1')).toBeNull();
  });
});

describe('nextBidderOcrProvenance：写入一家标记之后的 aiProvenance（没有要改的返回原对象）', () => {
  const NO_MARKS = { technical: [], business: [] };
  const MARKS = { technical: [{ page: 107, remediation: 'strips_red' }], business: [] };

  it('本家有标记：写入本家条目，其余键与其他家不动', () => {
    const existing = { model: 'm', ocr: { bidders: { r2: { technical: [], business: [{ page: 3, remediation: 'trim' }] } } } };
    const next = nextBidderOcrProvenance(existing, 'r1', MARKS, new Set(['r1', 'r2']));
    expect(next).toEqual({
      model: 'm',
      ocr: {
        bidders: {
          r2: { technical: [], business: [{ page: 3, remediation: 'trim' }] },
          r1: { technical: [{ page: 107, remediation: 'strips_red' }], business: [] },
        },
      },
    });
    // 不改传入的对象
    expect(Object.keys(existing.ocr.bidders)).toEqual(['r2']);
  });

  it('本家没有标记、库里也没有本家的条目：返回原对象（同一个引用）', () => {
    const existing = { model: 'm' };
    expect(nextBidderOcrProvenance(existing, 'r1', NO_MARKS, new Set(['r1']))).toBe(existing);
    expect(nextBidderOcrProvenance(null, 'r1', NO_MARKS, new Set(['r1']))).toBeNull();
    const withOther = { ocr: { bidders: { r2: { technical: [{ page: 9, remediation: 'trim' }], business: [] } } } };
    expect(nextBidderOcrProvenance(withOther, 'r1', NO_MARKS, new Set(['r1', 'r2']))).toBe(withOther);
  });

  it('本家这一轮没有标记、上一轮留过：摘掉本家的旧条目', () => {
    // 单家重试之后识别结果变了：上一轮的标记不能继续显示
    const existing = { ocr: { bidders: { r1: { technical: [{ page: 5, remediation: 'trim' }], business: [] } } } };
    const next = nextBidderOcrProvenance(existing, 'r1', NO_MARKS, new Set(['r1']));
    expect(readBidderOcrProvenance(next, 'r1')).toBeNull();
    expect(next).toEqual({ ocr: { bidders: {} } });
  });

  it('已经不在这一任务里的家（重新分析前的旧行）的条目顺手摘掉', () => {
    const existing = {
      model: 'm',
      ocr: { bidders: { old1: { technical: [], business: [] }, r2: { technical: [], business: [] } } },
    };
    expect(nextBidderOcrProvenance(existing, 'r1', MARKS, new Set(['r1', 'r2']))).toEqual({
      model: 'm',
      ocr: {
        bidders: {
          r2: { technical: [], business: [] },
          r1: { technical: [{ page: 107, remediation: 'strips_red' }], business: [] },
        },
      },
    });
    // 本家没有标记时也摘：只为了收拾旧条目动一次库
    expect(nextBidderOcrProvenance(existing, 'r1', NO_MARKS, new Set(['r1', 'r2']))).toEqual({
      model: 'm',
      ocr: { bidders: { r2: { technical: [], business: [] } } },
    });
  });

  it('查不出这一任务有哪些家时不摘旧条目（宁可不删）', () => {
    const existing = { ocr: { bidders: { old1: { technical: [], business: [] } } } };
    expect(nextBidderOcrProvenance(existing, 'r1', NO_MARKS, new Set())).toBe(existing);
    expect(nextBidderOcrProvenance(existing, 'r1', MARKS, new Set())).toEqual({
      ocr: {
        bidders: {
          old1: { technical: [], business: [] },
          r1: { technical: [{ page: 107, remediation: 'strips_red' }], business: [] },
        },
      },
    });
  });

  it('aiProvenance 里 ocr / bidders 不是对象时按没有旧条目处理', () => {
    expect(nextBidderOcrProvenance({ ocr: 'bad' }, 'r1', NO_MARKS, new Set(['r1']))).toEqual({ ocr: 'bad' });
    expect(readBidderOcrProvenance(nextBidderOcrProvenance({ ocr: { bidders: 'bad' } }, 'r1', MARKS, new Set(['r1'])), 'r1')).toEqual({
      technical: [{ page: 107, remediation: 'strips_red' }],
      business: [],
    });
  });
});

describe('buildOcrAttention：对外摘要装配', () => {
  it('按文档分组，只列有标记的文档，带引导语', () => {
    const tenderPages: TenderPage[] = [
      { page: 10, text: '', engine: 'local', remediation: 'local_multipass', attention: true },
    ];
    const provenance = mergeBidderOcrProvenance(null, 'r1', {
      technical: [{ page: 13, remediation: 'strips_red' }],
      business: [],
    });
    const summary = buildOcrAttention({
      tenderPages,
      aiProvenance: provenance,
      bidders: [
        { bidderResultId: 'r1', supplierId: 's1', supplierName: '甲公司' },
        { bidderResultId: 'r2', supplierId: 's2', supplierName: '乙公司' },
      ],
    });
    expect(summary).toEqual({
      guide: '请对照原件核对',
      documents: [
        {
          label: '采购文件',
          pages: [{ page: 10, note: '本机识别，可能不完整' }],
        },
        {
          label: '技术标',
          supplierId: 's1',
          supplierName: '甲公司',
          pages: [{ page: 13, note: '识别时去掉了红章，红章处的文字没有识别' }],
        },
      ],
    });
  });

  it('没有任何标记页时返回 null（不占位）', () => {
    expect(
      buildOcrAttention({
        tenderPages: [{ page: 1, text: '正文' }],
        aiProvenance: null,
        bidders: [{ bidderResultId: 'r1', supplierId: 's1', supplierName: '甲公司' }],
      }),
    ).toBeNull();
  });
});
