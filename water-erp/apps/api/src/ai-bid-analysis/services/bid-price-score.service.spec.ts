import { BidPriceScoreService } from './bid-price-score.service';
import { PriceFormulaService } from '../../bid/price-formula.service';
import { Prisma } from '@prisma/client';

describe('BidPriceScoreService', () => {
  const eligible = (id: string) => ({ id, decryptStatus: 'SUCCESS', submitStatus: '已提交', confirmStatus: 'CONFIRMED' });
  const row = (id: string, bidSupplierId: string, quotePrice: number | null, over: Record<string, unknown> = {}) => ({ id, bidSupplierId, keyInfo: quotePrice == null ? null : { quotePrice }, ...over });
  const project = (over: Record<string, unknown> = {}) => ({ priceFormulaConfig: null, evaluationMethod: 'manual', procurementMethod: '竞价采购', ceilingPrice: null, ...over });
  let prisma: any; let service: BidPriceScoreService;
  const setup = (task: unknown, proj: unknown, rows: unknown[], records: unknown[] = [], completed: unknown[] = [], suppliers: unknown[] = [eligible('bs-1'), eligible('bs-2'), eligible('bs-3')]) => {
    prisma = {
      aiBidAnalysisTask: { findUnique: jest.fn().mockResolvedValue(task) },
      bidProject: { findUnique: jest.fn().mockResolvedValue(proj) },
      aiBidderResult: { findMany: jest.fn().mockResolvedValueOnce(rows).mockResolvedValue(completed), update: jest.fn().mockResolvedValue({}) },
      bidOpeningRecord: { findMany: jest.fn().mockResolvedValue(records) },
      // 本服务查可评状态（select 带 confirmStatus）；单位工具只查 id
      bidSupplier: { findMany: jest.fn().mockImplementation(async (args: any) => (args?.select?.confirmStatus ? suppliers : suppliers.map((s: any) => ({ id: s.id })))) },
      supplierBidSubmission: { findMany: jest.fn().mockResolvedValue([]) },
    };
    service = new BidPriceScoreService(prisma, new PriceFormulaService());
  };
  const lowest = { priceFormulaConfig: { formulaType: 'lowest_price' }, evaluationMethod: 'lowest_price', procurementMethod: '竞价采购', ceilingPrice: new Prisma.Decimal('995000') };
  const task = { projectId: 'p-1', requirements: null };

  it('报价取开标记录并换算成万元；限价在库里是 Decimal 对象，也要换算成万元', async () => {
    setup(task, lowest, [row('br-1', 'bs-1', 999), row('br-2', 'bs-2', 99.2), row('br-3', 'bs-3', 99.05), row('br-4', 'bs-4', 0, { keyInfo: { quotePrice: '97.5' } })],
      [{ bidSupplierId: 'bs-1', amount: '98.5', amountUnit: '万元' }, { bidSupplierId: 'bs-2', amount: '面议', amountUnit: null }]);
    const ctx = await service.loadContext('t-1');
    expect(ctx.byBidder.get('br-1')?.priceWan).toBe(98.5);
    expect(ctx.byBidder.get('br-2')?.priceWan).toBe(99.2);   // 开标记录认不出来 → 关键信息里的报价
    expect(ctx.byBidder.get('br-3')?.priceWan).toBe(99.05);  // 没有开标记录 → 关键信息里的报价
    expect(ctx.byBidder.get('br-4')?.priceWan).toBe(97.5);   // 关键信息里的报价是数字字符串的也认（与原来一样）
    expect(ctx.ceilingPriceWan).toBe(99.5);
    expect(ctx.basis).toMatchObject({ kind: 'project_formula', formulaType: 'lowest_price' });
    expect([...ctx.enginePrices.keys()]).toEqual(['br-1', 'br-2', 'br-3']);
  });

  it('开标记录是旧轨文本：带「元」字的、千分位的、裸数字的都按官方的认法换算；实在认不出的退回关键信息报价', async () => {   // Review Focus 1
    setup(task, lowest, [row('br-1', 'bs-1', 50), row('br-2', 'bs-2', 60), row('br-3', 'bs-3', 70), row('br-4', 'bs-4', 80)],
      [{ bidSupplierId: 'bs-1', amount: '980000元', amountUnit: null }, { bidSupplierId: 'bs-2', amount: '1,000,000', amountUnit: null }, { bidSupplierId: 'bs-3', amount: '120万元', amountUnit: null }, { bidSupplierId: 'bs-4', amount: '面议', amountUnit: null }],
      [], [eligible('bs-1'), eligible('bs-2'), eligible('bs-3'), eligible('bs-4')]);
    const ctx = await service.loadContext('t-1');
    expect([...ctx.byBidder.values()].map((b) => b.priceWan).sort((a, b) => a - b)).toEqual([80, 98, 100, 120]);
    expect(ctx.benchmarkPricesWan).toEqual([98, 100, 120, 80]);
  });

  it('价格基准只取可评供应商（解密成功、未撤回、开标已确认）；没有分析行的可评供应商照常进基准', async () => {
    setup(task, lowest, [row('br-1', 'bs-1', 98.5), row('br-3', 'bs-3', 50)],
      [{ bidSupplierId: 'bs-1', amount: '98.5', amountUnit: '万元' }, { bidSupplierId: 'bs-2', amount: '90', amountUnit: '万元' }, { bidSupplierId: 'bs-3', amount: '50', amountUnit: '万元' }],
      [], [eligible('bs-1'), eligible('bs-2'), { ...eligible('bs-3'), confirmStatus: 'PENDING' }]);
    const ctx = await service.loadContext('t-1');
    expect(ctx.benchmarkPricesWan).toEqual([98.5, 90]);   // 第三家开标未确认 → 不进基准；第二家没有分析行 → 照常进
    expect(service.scoreOne(ctx, 'br-1', 100)).toMatchObject({ score: 91.4, priceBasis: { note: '有效报价 2 家，最低 90 万元，本报价 98.5 万元' } });
    // 开标未确认的那家：自己照常有分，但不拉低别人的基准
    expect(service.scoreOne(ctx, 'br-3', 100).score).toBe(100);
    expect(ctx.enginePrices.has('br-3')).toBe(false);
  });

  it('最低评标价法：三家分数与官方引擎按元算出来的逐分相同', async () => {
    setup(task, lowest, [row('br-1', 'bs-1', 98.5), row('br-2', 'bs-2', 99.2), row('br-3', 'bs-3', 99.05)]);
    const ctx = await service.loadContext('t-1');
    const [a, b, c] = ['br-1', 'br-2', 'br-3'].map((id) => service.scoreOne(ctx, id, 100));
    expect([a.score, b.score, c.score]).toEqual([100, 99.3, 99.4]);
    const official = new PriceFormulaService().calculate({ formulaType: 'lowest_price' }, new Map([['s1', 985000], ['s2', 992000], ['s3', 990500]]), 995000, 100);
    expect([...official.values()]).toEqual([100, 99.3, 99.4]);
    expect(a).toEqual({
      score: 100,
      reason: '价格分按最低评标价法计算：有效报价 3 家，最低 98.5 万元，本报价 98.5 万元',
      evidence: '公式计算（最低评标价法）',
      priceBasis: { kind: 'project_formula', label: '最低评标价法', source: '项目配置的价格公式', note: '有效报价 3 家，最低 98.5 万元，本报价 98.5 万元' },
    });
  });

  it('基准价偏离法、比例法照官方引擎算；报价超过最高限价只在依据里注明', async () => {
    setup(task, project({ priceFormulaConfig: { formulaType: 'benchmark_deviation', K: 1, penaltyRate: 2 }, evaluationMethod: 'comprehensive', procurementMethod: '询比采购', ceilingPrice: new Prisma.Decimal('1000000') }),
      [row('br-1', 'bs-1', 100), row('br-2', 'bs-2', 101)]);
    const dev = await service.loadContext('t-1');
    expect(service.scoreOne(dev, 'br-1', 30).score).toBe(30);
    expect(service.scoreOne(dev, 'br-2', 30).score).toBe(29.4);
    setup(task, project({ priceFormulaConfig: { formulaType: 'ratio' }, evaluationMethod: 'comprehensive', procurementMethod: '询比采购', ceilingPrice: new Prisma.Decimal('1000000') }),
      [row('br-1', 'bs-1', 110), row('br-2', 'bs-2', 120)]);
    const ratio = await service.loadContext('t-1');
    expect([service.scoreOne(ratio, 'br-1', 30).score, service.scoreOne(ratio, 'br-2', 30).score]).toEqual([27.3, 25]);
    setup(task, lowest, [row('br-1', 'bs-1', 98.5), row('br-2', 'bs-2', 99.6)]);
    const over = service.scoreOne(await service.loadContext('t-1'), 'br-2', 100);
    expect(over.score).toBe(98.9);
    expect(over.priceBasis?.note).toBe('有效报价 2 家，最低 98.5 万元，本报价 99.6 万元；本报价超过最高限价 99.5 万元');
  });

  it('资格审查不通过的单位价格分照常算、照常进基准', async () => {
    setup(task, lowest, [row('br-1', 'bs-1', 98.5, { qualificationStatus: '不通过' }), row('br-2', 'bs-2', 99.2)]);
    const ctx = await service.loadContext('t-1');
    expect(ctx.benchmarkPricesWan).toEqual([98.5, 99.2]);
    expect(service.scoreOne(ctx, 'br-1', 100).score).toBe(100);
  });

  it('估算法：口径是估算时结果与文字和原来一样，依据写明「仅供参考」；不在基准里的那家把基准加上自己再算', async () => {
    setup(task, project(), [row('br-1', 'bs-1', 100), row('br-2', 'bs-2', 100)]);
    expect(service.scoreOne(await service.loadContext('t-1'), 'br-1', 30)).toEqual({
      score: 30, reason: '报价 100，基准价 100.00，偏离 0.0%', evidence: '公式计算（基准价法）',
      priceBasis: { kind: 'mean_deviation', label: '报价偏离平均价估算', source: '项目未配置价格公式，采购文件也未载明最低价办法，仅供参考', note: '报价 100，基准价 100.00，偏离 0.0%' },
    });
    setup(task, project(), [row('br-1', 'bs-1', 100), row('br-3', 'bs-3', 80)], [], [], [eligible('bs-1'), eligible('bs-2'), { ...eligible('bs-3'), confirmStatus: 'PENDING' }]);
    expect(service.scoreOne(await service.loadContext('t-1'), 'br-3', 30).score).toBe(23.3);
  });

  it('多个价格项：合计按各项满分之和交给引擎（与官方同一个算法），再分摊到各项——各项之和与官方合计逐分相同', async () => {   // Review Focus 5
    // 这一家按满分 30 一次算是 25.3；三项各按满分 10 分别算会得 8.4 + 8.4 + 8.4 = 25.2
    const items = [
      { scoreItemId: 'a', category: 'PRICE', name: '甲', score: 0, maxScore: 10, reason: '报价数据不足，无法公式计算' },
      { scoreItemId: 'b', category: 'PRICE', name: '满分 0 的项', score: 0, maxScore: 0, reason: '' },
      { scoreItemId: 'c', category: 'PRICE', name: '乙', score: 0, maxScore: 10, reason: '报价数据不足，无法公式计算' },
      { scoreItemId: 'd', category: 'PRICE', name: '丙', score: 0, maxScore: 10, reason: '报价数据不足，无法公式计算' },
    ];
    setup(task, lowest, [row('br-1', 'bs-1', 94.8), row('br-2', 'bs-2', 80)],
      [{ bidSupplierId: 'bs-1', amount: '94.8', amountUnit: '万元' }, { bidSupplierId: 'bs-2', amount: '80', amountUnit: '万元' }],
      // （收尾重算会再读一次上下文，这一次假库返回的就是这批已完成行，带上 bidSupplierId 才能对上开标记录）
      [{ id: 'br-1', bidSupplierId: 'bs-1', keyInfo: null, scoreItems: items, categoryTotals: { PRICE: { score: 0, max: 30 } } }]);
    const ctx = await service.loadContext('t-1');
    const group = service.scoreGroup(ctx, 'br-1', [10, 0, 10, 10]);
    expect(group.map((g) => g.score)).toEqual([8.5, 0, 8.4, 8.4]);
    const official = new PriceFormulaService().calculate({ formulaType: 'lowest_price' }, new Map([['s1', 948000], ['s2', 800000]]), null, 30);
    expect(official.get('s1')).toBe(25.3);
    expect(Math.round(group.reduce((a, g) => a + g.score, 0) * 10) / 10).toBe(official.get('s1'));
    // 满分为 0 的那一项不带依据；另外三项的依据相同
    expect(group[1]).toEqual({ score: 0, reason: '', evidence: '', priceBasis: null });
    expect(group[0].priceBasis).toEqual(group[2].priceBasis);
    expect(group[0].reason).toBe('价格分按最低评标价法计算：有效报价 2 家，最低 80 万元，本报价 94.8 万元');
    // 收尾重算落库后：各项之和 = 报价维度合计 = 官方的数
    await service.recalculate('t-1');
    const data = prisma.aiBidderResult.update.mock.calls[0][0].data;
    expect(data.categoryTotals).toEqual({ PRICE: { score: 25.3, max: 30 } });
    expect(data.totalScore).toBe(25.3);
    expect((data.scoreItems as any[]).map((i) => i.score)).toEqual([8.5, 0, 8.4, 8.4]);
  });

  it('没有报价 → 0 分「数据不足」；价格项满分 ≤ 0 → 不算', async () => {   // Review Focus 3
    setup(task, lowest, [row('br-1', 'bs-1', 98.5), row('br-2', 'bs-2', 99.2)]);
    const ctx = await service.loadContext('t-1');
    expect(service.scoreOne(ctx, 'br-x', 30, null)).toEqual({ score: 0, reason: '报价数据不足，无法公式计算', evidence: '', priceBasis: null });
    expect(service.scoreOne(ctx, 'br-1', 0)).toEqual({ score: 0, reason: '', evidence: '', priceBasis: null });
  });

  it('收尾重算：逐家刷新价格分与依据，重加合计与总分；占位的「数据不足」换成依据，模型写的理由保留，报价一致性冲突的保持 0 分', async () => {
    const price = (reason: string) => ({ scoreItemId: 'sp', category: 'PRICE', name: '价格评分', score: 0, maxScore: 100, reason, evidence: '模型写的报价分析', confidence: 0.9 });
    const completed = [
      { id: 'br-1', keyInfo: { quotePrice: 98.5 }, scoreItems: [{ scoreItemId: 'st', category: 'TECHNICAL', name: '技术', score: 40, maxScore: 50 }, price('报价数据不足，无法公式计算')], categoryTotals: { PRICE: { score: 0, max: 100 }, TECHNICAL: { score: 40, max: 50 } }, totalScore: 40 },
      { id: 'br-2', keyInfo: { quotePrice: 99.2 }, scoreItems: [price('模型写的报价分析')], categoryTotals: { PRICE: { score: 0, max: 100 } }, totalScore: 0 },
      { id: 'br-3', keyInfo: { quotePrice: 99.6 }, scoreItems: [price('报价一致性冲突，该项 0 分')], categoryTotals: { PRICE: { score: 0, max: 100 } }, totalScore: 0 },
    ];
    setup(task, lowest, [row('br-1', 'bs-1', 98.5), row('br-2', 'bs-2', 99.2), row('br-3', 'bs-3', 99.6)], [], completed);
    await service.recalculate('t-1');
    const saved = prisma.aiBidderResult.update.mock.calls.map(([c]) => c);
    expect(saved.map((c) => c.where.id)).toEqual(['br-1', 'br-2']);
    expect(saved[0].data.scoreItems[1]).toMatchObject({ score: 100, reason: '价格分按最低评标价法计算：有效报价 3 家，最低 98.5 万元，本报价 98.5 万元', evidence: '模型写的报价分析', priceBasis: { kind: 'project_formula', label: '最低评标价法' } });
    expect(saved[0].data.categoryTotals).toEqual({ PRICE: { score: 100, max: 100 }, TECHNICAL: { score: 40, max: 50 } });
    expect(saved[0].data.totalScore).toBe(140);
    expect(saved[1].data.scoreItems[0]).toMatchObject({ score: 99.3, reason: '模型写的报价分析' });
  });

  it('收尾重算：有效报价不足两家时不动', async () => {
    setup(task, lowest, [row('br-1', 'bs-1', 98.5)]);
    await service.recalculate('t-1');
    expect(prisma.aiBidderResult.update).not.toHaveBeenCalled();
  });
});
