// apps/api/src/ai-bid-analysis/services/docx-generator.service.spec.ts
// 方案4：验证含 scoreItemsDetail 的 report 能完整渲染 DOCX（per-item 明细 + PRICE priceAnalysis）
import { DocxGeneratorService } from './docx-generator.service';
import JSZip = require('jszip');

describe('DocxGeneratorService — 方案4 逐项评分明细渲染', () => {
  let service: DocxGeneratorService;

  beforeEach(() => {
    service = new DocxGeneratorService();
  });

  it('含 scoreItemsDetail 的 report 正常生成 DOCX（per-item 明细 + PRICE priceAnalysis 不崩）', async () => {
    const report: any = {
      summary: { taskName: 'T', projectName: 'P', totalBidders: 1, completedBidders: 1 },
      ranking: [
        {
          rank: 1,
          bidderName: 'A公司',
          totalScore: '80.00',
          technicalScore: 40,
          commercialScore: 20,
          priceScore: 20,
          qualificationStatus: '通过',
          riskLevel: 'low',
        },
      ],
      scoreItemsDetail: [
        {
          bidderId: 'br-1',
          bidderName: 'A公司',
          totalScore: 80,
          starredResponse: { allMet: false, unmet: ['★号条款：安全生产许可证'] },
          categoryGroups: [
            {
              category: 'TECHNICAL',
              categoryName: '技术',
              score: 40,
              maxScore: 50,
              items: [
                {
                  name: '技术方案',
                  score: 16,
                  maxScore: 20,
                  reason: '方案引用施工工艺',
                  evidence: '第3章',
                  strengths: ['专项施工方案'],
                  weaknesses: ['应急预案不足'],
                  confidence: 0.85,
                },
                { name: '符合性项', score: 0, maxScore: 0, pass: true, reason: '满足' },
              ],
            },
            {
              category: 'PRICE',
              categoryName: '报价',
              score: 20,
              maxScore: 20,
              items: [
                {
                  name: '报价',
                  score: 20,
                  maxScore: 20,
                  reason: '报价合理，分项构成规范',
                  evidence: '策略：合理报价',
                  priceAnalysis: {
                    deviation: '+0%',
                    strategyAssessment: { type: '合理报价', confidence: 0.85 },
                    riskWarning: '无明显价格风险',
                  },
                },
              ],
            },
          ],
        },
      ],
      conclusion: '测试结论',
    };

    const buffer = await service.generate(report);

    expect(Buffer.isBuffer(buffer)).toBe(true);
    expect(buffer.length).toBeGreaterThan(0);
  });

  it('scoreItemsDetail 缺失时走"暂无"分支也能生成', async () => {
    const buffer = await service.generate({ conclusion: '无明细' } as any);
    expect(buffer.length).toBeGreaterThan(0);
  });
});

// 2026-12-02：结论三值、计算依据、资格列、★需人工核对都写进文档；旧结果的样子不变
describe('DocxGeneratorService — 待核对、计算依据、资格列、★需人工核对（2026-12-02）', () => {
  let service: DocxGeneratorService;

  beforeEach(() => {
    service = new DocxGeneratorService();
  });

  const documentText = async (buffer: Buffer) =>
    (await (await JSZip.loadAsync(buffer)).file('word/document.xml')!.async('string')).replace(/<[^>]+>/g, '');

  it('待核对、需人工核对、计算依据、资格列都写进了文档；旧结果的样子不变', async () => {   // Review Focus 3、5 的旧数据面
    const basis = { kind: 'project_formula', label: '最低评标价法', source: '项目配置的价格公式', note: '有效报价 2 家' };
    const legacyText = await documentText(await service.generate({
      summary: { scoringMethod: '按评分标准逐项评分' },
      ranking: [{ rank: 1, bidderName: 'A公司', totalScore: '80.00', technicalScore: 40, commercialScore: 20, priceScore: 20, qualificationStatus: '不通过', riskLevel: 'high' }],
      scoreItemsDetail: [{ bidderId: 'br-1', bidderName: 'A公司', totalScore: 80, starredResponse: { allMet: true, unmet: [] }, categoryGroups: [{ category: 'TECHNICAL', categoryName: '技术', score: 80, maxScore: 80, items: [{ name: '技术方案', score: 80, maxScore: 80 }] }] }],
      conclusion: '测试结论',
    } as any));
    expect(legacyText).toContain('排名投标人总分技术分商务分报价分资格');
    expect(legacyText).toContain('不通过');
    expect(legacyText).toContain('★ 实质性条款：全部响应满足');
    expect(legacyText).not.toContain('计算依据');
    expect(legacyText).not.toContain('【待核对】');

    const currentText = await documentText(await service.generate({
      summary: { scoringMethod: '价格分按最低评标价法计算（项目配置的价格公式），其余评分项按评分标准逐项评分' },
      ranking: [{ rank: 1, bidderName: 'A公司', totalScore: '80.00', qualificationStatus: '通过', riskLevel: 'low' }],
      scoreItemsDetail: [{ bidderId: 'br-1', bidderName: 'A公司', totalScore: 80, starredResponse: { allMet: true, unmet: [], pending: ['★条款一'] }, categoryGroups: [
        { category: 'QUALIFICATION', categoryName: '资格', score: 0, maxScore: 0, items: [{ name: '资格性审查', score: 0, maxScore: 0, pass: null }] },
        { category: 'PRICE', categoryName: '报价', score: 80, maxScore: 80, items: [{ name: '价格评分', score: 80, maxScore: 80, reason: '模型写的分析', priceBasis: basis }] },
      ] }],
      conclusion: '测试结论',
    } as any));
    expect(currentText).toContain('【待核对】资格性审查：0/0');
    expect(currentText).toContain('★ 实质性条款需人工核对（1 项）：');
    expect(currentText).toContain('？ ★条款一');
    expect(currentText.indexOf('计算依据：最低评标价法（项目配置的价格公式）——有效报价 2 家')).toBeLessThan(currentText.indexOf('理由：模型写的分析'));
    expect(currentText).toContain('价格分按最低评标价法计算（项目配置的价格公式），其余评分项按评分标准逐项评分');
  });
});

// 2026-12-02（用户裁定）：价格分是程序按评标办法算的，模型对报价另写的文字与分数没有对应关系——
// 配了价格公式时模型写的那几行不进文档；其余口径照常显示，但理由那一行标明「报价分析（仅供参考）」。
// 2026-12-03（用户同意）：没配公式的最低价类办法（分数同样是程序按评标办法算的）也不进文档。
// 规则在 @water-erp/shared 的 priceItemText，这里守的是文档这一侧的接线。
describe('DocxGeneratorService — 价格项里模型写的文字（2026-12-02）', () => {
  let service: DocxGeneratorService;

  beforeEach(() => {
    service = new DocxGeneratorService();
  });

  const documentText = async (buffer: Buffer) =>
    (await (await JSZip.loadAsync(buffer)).file('word/document.xml')!.async('string')).replace(/<[^>]+>/g, '');

  const MODEL_REASON = '本JSON按20分制模拟价格合理性评价';
  const MODEL_EVIDENCE = '策略：合理报价（置信度 0.72）；偏离 -0.71%；基准价 154';
  const priceAnalysis = {
    analysis: MODEL_REASON,
    deviation: '-0.71%',
    strategyAssessment: { type: '合理报价', confidence: 0.72 },
    riskWarning: '报价贴近限价',
  };
  const formulaBasis = { kind: 'project_formula', label: '最低评标价法', source: '项目配置的价格公式', note: '有效报价 3 家' };
  /** 一份文档：技术项一条（普通理由与证据）+ 价格项一条（由用例给） */
  const reportWith = (priceItem: Record<string, unknown>) =>
    ({
      summary: { scoringMethod: '按评分标准逐项评分' },
      ranking: [{ rank: 1, bidderName: '甲公司', totalScore: '80.00', qualificationStatus: '通过', riskLevel: 'low' }],
      scoreItemsDetail: [
        {
          bidderId: 'br-1',
          bidderName: '甲公司',
          totalScore: 80,
          starredResponse: { allMet: true, unmet: [] },
          categoryGroups: [
            {
              category: 'TECHNICAL',
              categoryName: '技术',
              score: 60,
              maxScore: 60,
              items: [{ name: '技术方案', score: 60, maxScore: 60, reason: '方案引用施工工艺', evidence: '第3章' }],
            },
            { category: 'PRICE', categoryName: '报价', score: 20, maxScore: 20, items: [priceItem] },
          ],
        },
      ],
      conclusion: '测试结论',
    }) as any;

  it('配了公式：模型写的理由、证据、报价策略、偏离度、价格风险都不进文档，只留计算依据；别的评分项照常', async () => {
    const text = await documentText(
      await service.generate(
        reportWith({ name: '价格评分', score: 20, maxScore: 20, reason: MODEL_REASON, evidence: MODEL_EVIDENCE, priceAnalysis, priceBasis: formulaBasis }),
      ),
    );
    expect(text).toContain('计算依据：最低评标价法（项目配置的价格公式）——有效报价 3 家');
    expect(text).not.toContain('本JSON按20分制');
    expect(text).not.toContain('策略：合理报价');
    expect(text).not.toContain('报价策略：');
    expect(text).not.toContain('偏离度：');
    expect(text).not.toContain('价格风险：');
    expect(text).not.toContain('报价分析（仅供参考）');
    expect(text).toContain('理由：方案引用施工工艺');
    expect(text).toContain('证据：第3章');
  });

  it('没配公式、按估算口径：模型写的照常显示，理由那一行标明「报价分析（仅供参考）」，证据不带「证据」标题', async () => {
    const text = await documentText(
      await service.generate(
        reportWith({
          name: '价格评分',
          score: 20,
          maxScore: 20,
          reason: MODEL_REASON,
          evidence: MODEL_EVIDENCE,
          priceAnalysis,
          priceBasis: { kind: 'mean_deviation', label: '报价偏离平均价估算', source: '评标办法未配价格公式', note: '报价 154，基准价 155，偏离 -0.6%' },
        }),
      ),
    );
    expect(text).toContain('计算依据：报价偏离平均价估算（评标办法未配价格公式）——报价 154，基准价 155，偏离 -0.6%');
    expect(text.indexOf('计算依据：报价偏离平均价估算')).toBeLessThan(text.indexOf('报价分析（仅供参考）：'));
    expect(text).toContain(`报价分析（仅供参考）：${MODEL_REASON}`);
    expect(text).not.toContain(`理由：${MODEL_REASON}`);
    expect(text).toContain(MODEL_EVIDENCE);
    expect(text).not.toContain('证据：策略：');
    expect(text).toContain('报价策略：合理报价（置信度 72%）');
    expect(text).toContain('偏离度：-0.71%');
    expect(text).toContain('价格风险：报价贴近限价');
    expect(text).toContain('理由：方案引用施工工艺');
    expect(text).toContain('证据：第3章');
  });

  it('没配公式、办法是最低价类（依据是项目的评标办法或采购文件载明的评标办法）：同样只有计算依据，模型写的那几行不进文档', async () => {
    for (const source of ['项目的评标办法', '采购文件载明的评标办法']) {
      const text = await documentText(
        await service.generate(
          reportWith({
            name: '价格评分',
            score: 20,
            maxScore: 20,
            reason: MODEL_REASON,
            evidence: MODEL_EVIDENCE,
            priceAnalysis,
            priceBasis: { ...formulaBasis, kind: 'lowest_price_rule', source },
          }),
        ),
      );
      expect(text).toContain(`计算依据：最低评标价法（${source}）——有效报价 3 家`);
      expect(text).not.toContain('本JSON按20分制');
      expect(text).not.toContain('策略：合理报价');
      expect(text).not.toContain('报价策略：');
      expect(text).not.toContain('偏离度：');
      expect(text).not.toContain('价格风险：');
      expect(text).not.toContain('报价分析（仅供参考）');
      expect(text).toContain('理由：方案引用施工工艺');
      expect(text).toContain('证据：第3章');
    }
  });

  it('旧结果没有计算依据：不看口径，模型写的照常显示并标明；没有「计算依据」那一行', async () => {
    const text = await documentText(
      await service.generate(reportWith({ name: '报价', score: 20, maxScore: 20, reason: MODEL_REASON, evidence: MODEL_EVIDENCE, priceAnalysis })),
    );
    expect(text).not.toContain('计算依据');
    expect(text).toContain(`报价分析（仅供参考）：${MODEL_REASON}`);
    expect(text).toContain('报价策略：合理报价（置信度 72%）');
  });

  it('程序写的理由不受影响：未计价格分照旧出「理由」，不带模型写的报价分析', async () => {
    const notCounted = '开标记录里没有这家可识别的报价，未计价格分';
    const text = await documentText(
      await service.generate(reportWith({ name: '价格评分', score: 0, maxScore: 20, reason: notCounted, evidence: '', priceBasis: { ...formulaBasis, note: notCounted } })),
    );
    expect(text).toContain(`计算依据：最低评标价法（项目配置的价格公式）——${notCounted}`);
    expect(text).toContain(`理由：${notCounted}`);
    expect(text).not.toContain('报价分析（仅供参考）');
  });

  it('程序写的理由 + 模型只给了结构化分析（没写正文）：理由还是「理由」；配了公式时模型写的那一行证据不显示', async () => {
    const text = await documentText(
      await service.generate(
        reportWith({
          name: '价格评分',
          score: 20,
          maxScore: 20,
          reason: '价格分按最低评标价法计算：有效报价 3 家',
          evidence: MODEL_EVIDENCE,
          priceAnalysis: { deviation: '-0.71%' },
          priceBasis: formulaBasis,
        }),
      ),
    );
    expect(text).toContain('理由：价格分按最低评标价法计算：有效报价 3 家');
    expect(text).not.toContain('策略：合理报价');
  });

  it('程序写的理由 + 模型写的证据、没配公式：与改造前一样（理由带「理由」，证据带「证据」标题）', async () => {
    const text = await documentText(
      await service.generate(
        reportWith({
          name: '价格评分',
          score: 20,
          maxScore: 20,
          reason: '价格分按报价偏离平均价估算：报价 154，基准价 155，偏离 -0.6%',
          evidence: MODEL_EVIDENCE,
          priceAnalysis: { deviation: '-0.71%' },
          priceBasis: { kind: 'mean_deviation', label: '报价偏离平均价估算', source: '评标办法未配价格公式', note: '报价 154，基准价 155，偏离 -0.6%' },
        }),
      ),
    );
    expect(text).toContain('理由：价格分按报价偏离平均价估算：报价 154，基准价 155，偏离 -0.6%');
    expect(text).toContain(`证据：${MODEL_EVIDENCE}`);
    expect(text).not.toContain('报价分析（仅供参考）');
  });

  it('存量结果里的报价一致性冲突项（理由是程序结论、证据是模型写的、没有计算依据）：与改造前一样', async () => {
    const text = await documentText(
      await service.generate(
        reportWith({ name: '价格评分', score: 0, maxScore: 20, reason: '报价一致性冲突，该项 0 分', evidence: MODEL_EVIDENCE, priceAnalysis }),
      ),
    );
    expect(text).toContain('理由：报价一致性冲突，该项 0 分');
    expect(text).toContain(`证据：${MODEL_EVIDENCE}`);
    expect(text).toContain('报价策略：合理报价（置信度 72%）');
    expect(text).not.toContain('报价分析（仅供参考）');
  });
});

describe('DocxGeneratorService — 九、识别说明（2026-12-04 难页识别第三层）', () => {
  const service = new DocxGeneratorService();
  const minReport: any = {
    summary: { taskName: 'T', projectName: 'P', totalBidders: 2, completedBidders: 2 },
    ranking: [],
    conclusion: '综合结论',
  };

  async function extractText(buf: Buffer): Promise<string> {
    const zip = await JSZip.loadAsync(buf);
    const xml = await zip.file('word/document.xml')!.async('string');
    return xml.replace(/<[^>]+>/g, '');
  }

  it('有标记页时输出「九、识别说明」、逐文档页码说明与引导语', async () => {
    const buf = await service.generate(minReport, {
      guide: '请对照原件核对',
      documents: [
        { label: '采购文件', pages: [{ page: 10, note: '本机识别，可能不完整' }] },
        {
          label: '技术标',
          supplierName: '甲公司',
          pages: [{ page: 13, note: '识别时去掉了红章，红章处的文字没有识别' }],
        },
      ],
    });
    const text = await extractText(buf);
    expect(text).toContain('九、识别说明');
    expect(text).toContain('请对照原件核对');
    expect(text).toContain('采购文件');
    expect(text).toContain('第 10 页：本机识别，可能不完整');
    expect(text).toContain('甲公司 · 技术标');
    expect(text).toContain('第 13 页：识别时去掉了红章，红章处的文字没有识别');
  });

  it('没有标记页时不输出「九、识别说明」', async () => {
    const text = await extractText(await service.generate(minReport, null));
    expect(text).not.toContain('九、识别说明');
  });
});

// 2026-12-16 终审（术语基线第 3.1 节、第 6 节）：关键信息对比表头「报价（万元）」「法定代表人」
// （旧「报价(万元)」「法人」）、串通投标证据行「涉及投标人」（旧「涉及单位」）。只改这四处字面——
// 报告标题与正文口径维持现状（2026-12-14 裁定「AI 分析报告维持现状」）。
describe('DocxGeneratorService — 关键信息表头与串通证据行的用词（2026-12-16）', () => {
  const service = new DocxGeneratorService();
  const minReport: any = {
    summary: { taskName: 'T', projectName: 'P', totalBidders: 2, completedBidders: 2 },
    ranking: [],
    conclusion: '综合结论',
  };

  async function extractText(buf: Buffer): Promise<string> {
    const zip = await JSZip.loadAsync(buf);
    const xml = await zip.file('word/document.xml')!.async('string');
    return xml.replace(/<[^>]+>/g, '');
  }

  it('表头「报价（万元）」「法定代表人」，缺项备注「法定代表人未提取」；旧写法不得残留', async () => {
    const text = await extractText(await service.generate({
      ...minReport,
      keyInfoComparison: [
        { bidderName: '甲公司', quotePrice: 98.5, legalPerson: '', qualificationLevel: '一级', projectManager: '张三', constructionPeriod: '90日', warrantyPeriod: '1年' },
      ],
    } as any));
    expect(text).toContain('投标人报价（万元）法定代表人资质等级业绩数项目经理工期质保期');
    expect(text).toContain('甲公司：法定代表人未提取');
    expect(text).not.toContain('报价(万元)');
    expect(text).not.toContain('法人未提取');
  });

  it('串通投标证据行写「涉及投标人」，不写「涉及单位」', async () => {
    const text = await extractText(await service.generate({
      ...minReport,
      riskStats: { lowCount: 2, mediumCount: 0, highCount: 0, fraudRiskLevel: 'high' },
      fraudIndicators: {
        indicators: [
          {
            description: '联系方式重合',
            ruleCode: 'F01',
            confidence: 0.95,
            evidenceItems: [{ label: '联系电话', value: '138****0000', bidders: ['甲公司', '乙公司'], explanation: '两家投标人联系电话相同' }],
          },
        ],
      },
    } as any));
    expect(text).toContain('证据：联系电话 = 138****0000；涉及投标人：甲公司、乙公司；说明：两家投标人联系电话相同');
    expect(text).not.toContain('涉及单位');
  });
});
