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
    expect(legacyText).toContain('排名投标单位总分技术分商务分报价分资格');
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
