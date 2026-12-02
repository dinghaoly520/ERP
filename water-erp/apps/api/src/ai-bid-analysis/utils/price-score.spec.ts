import { allocatePriceTotal, resolvePriceScoreBasis, meanDeviationPriceScore, isLowestPriceBasis, isPriceEligibleSupplier } from './price-score';

describe('allocatePriceTotal（价格分合计按各项满分分摊）', () => {
  it('各项之和与合计逐分相等；余下的 0.1 分给小数部分最大的项，并列给靠前的', () => {
    expect(allocatePriceTotal(25.3, [20, 10])).toEqual([16.9, 8.4]);
    expect(allocatePriceTotal(24.2, [20, 10])).toEqual([16.1, 8.1]);
    expect(allocatePriceTotal(24.3, [20, 10])).toEqual([16.2, 8.1]);
    expect(allocatePriceTotal(25.3, [10, 10, 10])).toEqual([8.5, 8.4, 8.4]);
    expect(allocatePriceTotal(10, [7.5, 2.5])).toEqual([7.5, 2.5]);
  });
  it('只有一项、满分为 0 的项、合计为 0、合计超过满分之和', () => {
    expect(allocatePriceTotal(100, [100])).toEqual([100]);
    expect(allocatePriceTotal(30, [20, 0, 10])).toEqual([20, 0, 10]);
    expect(allocatePriceTotal(0, [20, 10])).toEqual([0, 0]);
    expect(allocatePriceTotal(35, [20, 10])).toEqual([20, 10]);
    expect(allocatePriceTotal(24, [])).toEqual([]);
  });
  it('随机核对：满分合计为 100 的任意拆分，分摊后各项之和都等于合计、每项不超过自己的满分', () => {
    let seed = 20261202;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let round = 0; round < 2000; round++) {
      const n = 1 + Math.floor(next() * 4);
      const raw = Array.from({ length: n }, () => 1 + next() * 40);
      const sum = raw.reduce((a, b) => a + b, 0);
      const maxes = raw.map((m) => Math.round((m * 1000) / sum) / 10);
      const total = Math.floor(next() * 1001) / 10;
      const shares = allocatePriceTotal(total, maxes);
      const got = Math.round(shares.reduce((a, b) => a + b, 0) * 10) / 10;
      expect(got).toBe(Math.min(total, Math.round(maxes.reduce((a, b) => a + b, 0) * 10) / 10));
      shares.forEach((s, i) => {
        expect(s).toBeGreaterThanOrEqual(0);
        expect(s).toBeLessThanOrEqual(maxes[i] + 1e-9);
      });
    }
  });
});


describe('isPriceEligibleSupplier（可评供应商，镜像官方的取数范围）', () => {
  const ok = { decryptStatus: 'SUCCESS', submitStatus: '已提交', confirmStatus: 'CONFIRMED' };
  // 2026-12-02 用户裁定（推翻此前「判废的单位照常进基准」）：被标记废标的单位不进价格基准，与 :3007 官方预览同一范围
  it('解密成功、未撤回、开标已确认、没有被标记废标四个都成立才算；被标记废标的不算', () => {
    expect(isPriceEligibleSupplier(ok)).toBe(true);
    expect(isPriceEligibleSupplier({ ...ok, bidValidity: 'valid' })).toBe(true);
    expect(isPriceEligibleSupplier({ ...ok, bidValidity: null })).toBe(true);
    expect(isPriceEligibleSupplier({ ...ok, bidValidity: 'invalid' })).toBe(false);
    expect(isPriceEligibleSupplier({ ...ok, decryptStatus: 'DANGER' })).toBe(false);
    expect(isPriceEligibleSupplier({ ...ok, submitStatus: '已撤回' })).toBe(false);
    expect(isPriceEligibleSupplier({ ...ok, confirmStatus: 'PENDING' })).toBe(false);
    expect(isPriceEligibleSupplier({ ...ok, confirmStatus: 'EXCEPTION' })).toBe(false);
  });
});

describe('resolvePriceScoreBasis', () => {
  const project = (over = {}) => ({ priceFormulaConfig: null, evaluationMethod: 'manual', procurementMethod: '竞价采购', ceilingPrice: null, ...over });
  const tender = (priceEvaluationMethod?: string, priceMethod?: string): any => ({
    projectName: 'p', projectType: '竞价采购', qualificationRequirements: [], technicalRequirements: [], commercialRequirements: [],
    priceEvaluationMethod, scoringRules: { technicalMax: 0, commercialMax: 0, priceMax: 100, technicalWeights: {}, commercialWeights: {}, priceMethod, notes: '' },
  });

  it('项目配置了公式 → 按该公式，名称与 :3007 同一份', () => {
    expect(resolvePriceScoreBasis(project({ priceFormulaConfig: { formulaType: 'lowest_price' } }), null)).toMatchObject({ kind: 'project_formula', formulaType: 'lowest_price', label: '最低评标价法', source: '项目配置的价格公式' });
    const c = resolvePriceScoreBasis(project({ priceFormulaConfig: { formulaType: 'benchmark_deviation', K: 0.95, penaltyRate: 3 }, ceilingPrice: 1000000 }), null);
    expect(c).toMatchObject({ kind: 'project_formula', formulaType: 'benchmark_deviation', label: '基准价偏离法' });
    expect(c.config).toEqual({ formulaType: 'benchmark_deviation', K: 0.95, penaltyRate: 3 });
  });

  it('公式配置是 {} 或类型不合法 → 与 :3007 的规则一致：最低评标价法', () => {   // Review Focus 4
    expect(resolvePriceScoreBasis(project({ priceFormulaConfig: {} }), null)).toMatchObject({ kind: 'project_formula', formulaType: 'lowest_price', config: { formulaType: 'lowest_price' } });
    expect(resolvePriceScoreBasis(project({ priceFormulaConfig: { formulaType: 'bogus' } }), null).formulaType).toBe('lowest_price');
  });

  it('基准价偏离法、比例法缺最高限价 → 改按最低评标价法，来源里写明原因', () => {
    const b = resolvePriceScoreBasis(project({ priceFormulaConfig: { formulaType: 'ratio' } }), null);
    expect(b).toMatchObject({ kind: 'project_formula', formulaType: 'lowest_price' });
    expect(b.source).toBe('项目配置的是比例法，但项目未设置最高限价，暂按最低评标价法估算');
    expect(resolvePriceScoreBasis(project({ priceFormulaConfig: { formulaType: 'benchmark_deviation' }, ceilingPrice: '0' }), null).source)
      .toBe('项目配置的是基准价偏离法，但项目未设置最高限价，暂按最低评标价法估算');
  });

  it('没配公式、评标办法是最低价类 → 最低评标价法，来源是项目的评标办法（办法为空先按采购方式推导）', () => {
    expect(resolvePriceScoreBasis(project({ evaluationMethod: 'lowest_price' }), null)).toMatchObject({ kind: 'lowest_price_rule', formulaType: 'lowest_price', source: '项目的评标办法' });
    expect(resolvePriceScoreBasis(project({ evaluationMethod: null, procurementMethod: '谈判采购' }), null).source).toBe('项目的评标办法');
  });

  it('没配公式、办法是专家评审手填/不评分/未知 → 看采购文件的文字', () => {
    expect(resolvePriceScoreBasis(project(), tender('经评审的最低投标价法'))).toMatchObject({ kind: 'lowest_price_rule', source: '采购文件载明的评标办法' });
    expect(resolvePriceScoreBasis(project({ evaluationMethod: 'none' }), tender('综合评分法', '最低价优先')).kind).toBe('lowest_price_rule');
    expect(resolvePriceScoreBasis(project(), tender('综合评分法', '基准价法'))).toMatchObject({ kind: 'mean_deviation', formulaType: null, config: null, source: '项目未配置价格公式，采购文件也未载明最低价办法，仅供参考' });
    expect(resolvePriceScoreBasis(project(), null).kind).toBe('mean_deviation');
  });

  it('评标办法明确是综合评估法且没配公式 → 不被采购文件的文字改写', () => {
    expect(resolvePriceScoreBasis(project({ evaluationMethod: 'comprehensive' }), tender('最低价中标')).kind).toBe('mean_deviation');
  });
});

describe('meanDeviationPriceScore（原估算法，结果与文字不变）', () => {
  it('等于基准价满分；每偏离 1% 扣 2 分比例；文字照旧', () => {
    expect(meanDeviationPriceScore(100, [90, 100, 110], 30)).toEqual({ score: 30, reason: '报价 100，基准价 100.00，偏离 0.0%', evidence: '公式计算（基准价法）' });
    expect(meanDeviationPriceScore(110, [100, 100, 100], 30)?.score).toBe(24);
    expect(meanDeviationPriceScore(200, [100], 30)?.score).toBe(0);
    expect(isLowestPriceBasis({ kind: 'mean_deviation', formulaType: null, config: null, label: '', source: '' })).toBe(false);
  });
  it('报价缺失、没有基准价、基准价为 0 → null（调用方给「数据不足」）', () => {
    expect(meanDeviationPriceScore(null, [100], 30)).toBeNull();
    expect(meanDeviationPriceScore(100, [], 30)).toBeNull();
    expect(meanDeviationPriceScore(100, [0, 0], 30)).toBeNull();
  });
});
