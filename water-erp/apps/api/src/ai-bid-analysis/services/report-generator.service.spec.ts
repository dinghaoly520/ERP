// apps/api/src/ai-bid-analysis/services/report-generator.service.spec.ts
// 修复 BUSINESS/COMMERCIAL 命名 bug：categoryTotals key 是 BUSINESS（schema:78），不是 COMMERCIAL
import { ReportGeneratorService } from './report-generator.service';
import { PRICE_NOT_COUNTED_REASON } from '../utils/price-score';

describe('ReportGeneratorService — categoryTotals key（BUSINESS 非 COMMERCIAL）', () => {
  let service: ReportGeneratorService;

  beforeEach(() => {
    service = new ReportGeneratorService();
  });

  it('generateRanking 从 categoryTotals.BUSINESS 读出商务分', () => {
    const bidders: any[] = [
      {
        id: 'br-1',
        status: 'COMPLETED',
        totalScore: 80,
        categoryTotals: {
          TECHNICAL: { score: 40, max: 50 },
          BUSINESS: { score: 20, max: 30 },
          PRICE: { score: 20, max: 20 },
        },
        qualificationStatus: '通过',
        riskLevel: 'low',
        bidSupplier: { supplierName: 'A公司' },
      },
    ];

    const ranking = (service as any).generateRanking(bidders);

    expect(ranking).toHaveLength(1);
    expect(ranking[0].commercialScore).toBe(20); // bug: 曾因 totals.COMMERCIAL 恒 null
    expect(ranking[0].technicalScore).toBe(40);
    expect(ranking[0].priceScore).toBe(20);
  });
});

describe('ReportGeneratorService — generateScoreItemsDetail（方案4：per-item 明细展平）', () => {
  let service: ReportGeneratorService;
  beforeEach(() => {
    service = new ReportGeneratorService();
  });

  it('把 bidder.scoreItems 按 category 分组，含 reason/strengths/weaknesses/priceAnalysis', () => {
    const bidders: any[] = [
      {
        id: 'br-1',
        status: 'COMPLETED',
        totalScore: 56,
        bidSupplier: { supplierName: 'A公司' },
        scoreItems: [
          { scoreItemId: 'si-1', category: 'TECHNICAL', name: '技术方案', score: 16, maxScore: 20, reason: '方案引用施工工艺', evidence: '第3章', strengths: ['专项方案'], weaknesses: ['应急不足'], confidence: 0.85 },
          { scoreItemId: 'si-2', category: 'TECHNICAL', name: '人员配置', score: 8, maxScore: 10, reason: '项目经理资质强', strengths: ['高级工程师'], weaknesses: [] },
          { scoreItemId: 'si-p', category: 'PRICE', name: '报价', score: 20, maxScore: 20, reason: '报价与基准持平', evidence: '策略：合理报价', priceAnalysis: { deviation: '+0%', strategyAssessment: { type: '合理报价', confidence: 0.85 } } },
        ],
        categoryTotals: { TECHNICAL: { score: 24, max: 30 }, PRICE: { score: 20, max: 20 } },
        starredResponse: { allMet: false, unmet: ['★号条款：安全生产许可证'] },
      },
    ];

    const detail = (service as any).generateScoreItemsDetail(bidders);

    expect(detail).toHaveLength(1);
    expect(detail[0].bidderName).toBe('A公司');
    expect(detail[0].totalScore).toBe(56);
    expect(detail[0].starredResponse).toEqual({ allMet: false, unmet: ['★号条款：安全生产许可证'] });

    const tech = detail[0].categoryGroups.find((g: any) => g.category === 'TECHNICAL');
    expect(tech.categoryName).toBe('技术');
    expect(tech.score).toBe(24);
    expect(tech.maxScore).toBe(30);
    expect(tech.items).toHaveLength(2);
    expect(tech.items[0].strengths).toEqual(['专项方案']);
    expect(tech.items[0].weaknesses).toEqual(['应急不足']);
    expect(tech.items[0].reason).toBe('方案引用施工工艺');

    const price = detail[0].categoryGroups.find((g: any) => g.category === 'PRICE');
    expect(price.categoryName).toBe('报价');
    expect(price.items[0].priceAnalysis?.strategyAssessment?.type).toBe('合理报价');
  });

  it('跳过非 COMPLETED 的 bidder', () => {
    const bidders: any[] = [
      { id: 'br-1', status: 'FAILED', totalScore: null, bidSupplier: { supplierName: 'X' }, scoreItems: [], categoryTotals: {} },
      { id: 'br-2', status: 'COMPLETED', totalScore: 50, bidSupplier: { supplierName: 'A' }, scoreItems: [{ scoreItemId: 'si', category: 'TECHNICAL', name: 't', score: 10, maxScore: 10 }], categoryTotals: { TECHNICAL: { score: 10, max: 10 } } },
    ];
    const detail = (service as any).generateScoreItemsDetail(bidders);
    expect(detail).toHaveLength(1);
    expect(detail[0].bidderName).toBe('A');
  });
});

describe('ReportGeneratorService — 排名、评分方法与结论（2026-12-02）', () => {
  let service: ReportGeneratorService;
  beforeEach(() => { service = new ReportGeneratorService(); });
  const basis = { kind: 'project_formula', label: '最低评标价法', source: '项目配置的价格公式', note: '有效报价 3 家' };
  const bidder = (id: string, name: string, totalScore: number, qualificationStatus: string, over: Record<string, unknown> = {}) => ({
    id, status: 'COMPLETED', totalScore, qualificationStatus, riskLevel: 'low', bidSupplier: { supplierName: name }, scoreItems: [], categoryTotals: {}, keyInfo: {}, ...over,
  });
  const withPrice = (b: ReturnType<typeof bidder>, quotePrice: number) => ({ ...b, keyInfo: { quotePrice }, scoreItems: [{ scoreItemId: 'sp', category: 'PRICE', name: '价格评分', score: b.totalScore, maxScore: 100, priceBasis: basis }] });
  const task = { project: { name: '测试项目' } } as any;

  it('排名：资格审查不通过的排在最后，名次连续', () => {
    const ranking = (service as any).generateRanking([withPrice(bidder('br-1', '甲', 100, '通过'), 98.5), bidder('br-2', '乙', 99.4, '通过'), withPrice(bidder('br-3', '丙', 100, '不通过'), 98)]);
    expect(ranking.map((r) => [r.rank, r.bidderName, r.qualificationStatus])).toEqual([[1, '甲', '通过'], [2, '乙', '通过'], [3, '丙', '不通过']]);
  });

  it('评分方法按实际口径写；没有价格依据时写「按评分标准逐项评分」', () => {   // Review Focus 3
    expect((service as any).generateSummary(task, [withPrice(bidder('br-1', '甲', 100, '通过'), 98.5)])).toMatchObject({ scoringMethod: '价格分按最低评标价法计算（项目配置的价格公式），其余评分项按评分标准逐项评分' });
    expect((service as any).generateSummary(task, [bidder('br-1', '甲', 80, '通过')])).toMatchObject({ scoringMethod: '按评分标准逐项评分' });
    expect((service as any).generateSummary(task, [{ ...withPrice(bidder('br-1', '甲', 80, '通过'), 98.5), scoreItems: [{ category: 'PRICE', maxScore: 0, score: 0 }] }])).toMatchObject({ scoringMethod: '按评分标准逐项评分' });
  });

  it('最低价类办法：结论写「资格审查与响应性审查通过且报价最低的是…（报价）」，在资格通过的单位里取', () => {
    const text = (service as any).generateConclusion(task, [withPrice(bidder('br-3', '丙', 100, '不通过'), 98), withPrice(bidder('br-1', '甲', 100, '通过'), 98.5), withPrice(bidder('br-2', '乙', 99.4, '通过'), 99.2)], null);
    expect(text).toContain('本次分析共 3 家投标单位。按最低评标价法，资格审查与响应性审查通过且报价最低的是甲（报价 98.5 万元）。');
    expect(text).toContain('另有 1 家资格审查或响应性审查未通过，排在最后。');
    expect(text).not.toContain('综合评分最高');
  });

  it('其它办法保留「综合评分最高的是…」；有资格不通过的单位时加一句', () => {
    const text = (service as any).generateConclusion(task, [bidder('br-1', '甲', 88, '通过'), bidder('br-2', '乙', 80, '通过'), bidder('br-3', '丙', 95, '不通过')], null);
    expect(text).toContain('综合评分最高的是 甲，得分 88.0 分，高于第二名 乙 8.0 分。');
    expect(text).toContain('另有 1 家资格审查或响应性审查未通过，排在最后。');
  });

  it('全部不通过时写明，并沿用复核提示', () => {
    expect((service as any).generateConclusion(task, [bidder('br-1', '甲', 88, '不通过'), bidder('br-2', '乙', 80, '不通过')], null))
      .toBe('本次分析共 2 家投标单位，均未通过资格审查或响应性审查。\n\n复核提示：需核实资格材料后再进行后续评审判断。');
  });

  it('最低价类办法：报价先看计算依据里的本报价（开标记录口径），不看模型读出来的关键信息报价；排序说明不写「综合评分最高」', () => {
    // 甲的关键信息报价被读成 999（离谱），但开标记录是 99.05 → 第一名仍是甲，写的报价是依据里的 99.05
    const jia = { ...bidder('br-1', '甲', 100, '通过'), keyInfo: { quotePrice: 999 },
      scoreItems: [{ scoreItemId: 'sp', category: 'PRICE', name: '价格评分', score: 100, maxScore: 100, priceBasis: { ...basis, note: '有效报价 2 家，最低 99.05 万元，本报价 99.05 万元' } }] };
    const yi = withPrice(bidder('br-2', '乙', 99.4, '通过'), 150);
    const text = (service as any).generateConclusion(task, [yi, jia], null);
    expect(text).toContain('资格审查与响应性审查通过且报价最低的是甲（报价 99.05 万元）。');
    expect(text).toContain('排序说明：甲 资格审查与响应性审查通过、报价最低，风险等级为低。');
  });

  // 2026-12-02 用户裁定：开标记录认不出报价的可评单位不计价格分
  it('最低价类办法：未计价格分的单位（开标记录认不出报价）不参与「报价最低」的比较，不拿关键信息里的报价顶替', () => {
    const notCounted = { ...bidder('br-1', '甲', 40, '通过'), keyInfo: { quotePrice: 50 },
      scoreItems: [{ scoreItemId: 'sp', category: 'PRICE', name: '价格评分', score: 0, maxScore: 100, reason: PRICE_NOT_COUNTED_REASON, priceBasis: { ...basis, note: PRICE_NOT_COUNTED_REASON } }] };
    const yi = { ...bidder('br-2', '乙', 100, '通过'), keyInfo: { quotePrice: 150 },
      scoreItems: [{ scoreItemId: 'sp', category: 'PRICE', name: '价格评分', score: 100, maxScore: 100, priceBasis: { ...basis, note: '有效报价 2 家，最低 98.5 万元，本报价 98.5 万元' } }] };
    const text = (service as any).generateConclusion(task, [notCounted, yi], null);
    expect(text).toContain('资格审查与响应性审查通过且报价最低的是乙（报价 98.5 万元）。');
    expect(text).not.toContain('甲（报价');
  });

  it('报价分析（最低、最高、平均、离散度）不算未计价格分的单位，不拿关键信息里的报价顶替；全都未计时没有报价数据', () => {
    const notCounted = (id: string, name: string, quotePrice: number) => ({ ...bidder(id, name, 40, '通过'), keyInfo: { quotePrice },
      scoreItems: [{ scoreItemId: 'sp', category: 'PRICE', name: '价格评分', score: 0, maxScore: 100, reason: PRICE_NOT_COUNTED_REASON, priceBasis: { ...basis, note: PRICE_NOT_COUNTED_REASON } }] });
    const jia = notCounted('br-1', '甲', 50);
    const yi = withPrice(bidder('br-2', '乙', 100, '通过'), 98.5);
    const bing = withPrice(bidder('br-3', '丙', 99.4, '通过'), 99.2);
    const analysis = (service as any).generatePriceAnalysis([jia, yi, bing]);
    expect(analysis.lowest).toEqual({ bidderId: 'br-2', bidderName: '乙', price: 98.5 });
    expect(analysis.highest).toEqual({ bidderId: 'br-3', bidderName: '丙', price: 99.2 });
    expect(analysis.average).toBe('98.85');
    expect((service as any).generatePriceAnalysis([jia, notCounted('br-4', '丁', 60)])).toBeNull();
  });

  it('价格分的办法只按算出来的依据写：全都未计时评分方法写「按评分标准逐项评分」，结论不写「报价最低」', () => {
    const jia = { ...bidder('br-1', '甲', 40, '通过'), keyInfo: { quotePrice: 50 },
      scoreItems: [{ scoreItemId: 'sp', category: 'PRICE', name: '价格评分', score: 0, maxScore: 100, reason: PRICE_NOT_COUNTED_REASON, priceBasis: { ...basis, note: PRICE_NOT_COUNTED_REASON } }] };
    const yi = { ...bidder('br-2', '乙', 30, '通过'), keyInfo: { quotePrice: 60 },
      scoreItems: [{ scoreItemId: 'sp', category: 'PRICE', name: '价格评分', score: 0, maxScore: 100, reason: PRICE_NOT_COUNTED_REASON, priceBasis: { ...basis, note: PRICE_NOT_COUNTED_REASON } }] };
    expect((service as any).generateSummary(task, [jia, yi])).toMatchObject({ scoringMethod: '按评分标准逐项评分' });
    const text = (service as any).generateConclusion(task, [jia, yi], null);
    expect(text).toContain('综合评分最高的是 甲，得分 40.0 分，高于第二名 乙 10.0 分。');
    expect(text).not.toContain('报价最低');
  });

  it('最低价类办法：价格分并列（只保留一位小数）时按报价高低取第一名，不按名次', () => {
    // 乙总分靠前、价格分与甲并列 100.0，但报价比甲高 → 结论写甲
    const priced = (b: ReturnType<typeof bidder>, own: string, score: number) => ({ ...b,
      scoreItems: [{ scoreItemId: 'sp', category: 'PRICE', name: '价格评分', score, maxScore: 100, priceBasis: { ...basis, note: `有效报价 2 家，最低 ${own} 万元，本报价 ${own} 万元` } }] });
    const jia = priced({ ...bidder('br-1', '甲', 100, '通过'), categoryTotals: { PRICE: { score: 100, max: 100 } } }, '99', 100);
    const yi = priced({ ...bidder('br-2', '乙', 100.5, '通过'), categoryTotals: { PRICE: { score: 100, max: 100 }, TECHNICAL: { score: 0.5, max: 1 } } }, '99.04', 100);
    const text = (service as any).generateConclusion(task, [jia, yi], null);
    expect(text).toContain('资格审查与响应性审查通过且报价最低的是甲（报价 99 万元）。');
    // 都没有报价的那家不参与比较：另一家有报价就是它
    const none = bidder('br-3', '丙', 100, '通过');
    expect((service as any).generateConclusion(task, [none, jia], null)).toContain('报价最低的是甲（报价 99 万元）。');
    // 都没有报价：取名次靠前的，不写括号（价格依据由另一家带出来，办法才算最低价类）
    const failed = withPrice(bidder('br-4', '戊', 100, '不通过'), 98);
    const textNone = (service as any).generateConclusion(task, [none, bidder('br-5', '丁', 90, '通过'), failed], null);
    expect(textNone).toContain('报价最低的是丙。');
    expect(textNone).not.toContain('（报价');
  });

  it('估算口径的评分方法写明「估算」与原因', () => {
    const estimated = { ...basis, kind: 'mean_deviation', label: '报价偏离平均价估算', source: '项目未配置价格公式，采购文件也未载明最低价办法，仅供参考' };
    const b = { ...bidder('br-1', '甲', 80, '通过'), keyInfo: { quotePrice: 98.5 }, scoreItems: [{ category: 'PRICE', maxScore: 100, score: 80, priceBasis: estimated }] };
    expect((service as any).generateSummary(task, [b])).toMatchObject({ scoringMethod: '价格分按报价偏离平均价估算（项目未配置价格公式，采购文件也未载明最低价办法，仅供参考），其余评分项按评分标准逐项评分' });
  });

  it('逐项明细带上计算依据', () => {
    expect((service as any).generateScoreItemsDetail([withPrice(bidder('br-1', '甲', 100, '通过'), 98.5)])[0].categoryGroups[0].items[0].priceBasis).toEqual(basis);
  });
});
