import { SupplierPortraitAnalysisService } from './supplier-portrait-analysis.service';

/** 给画像模型的「近期项目」里的投标状态按共享包 BID_SUBMIT_STATUS_LABEL 出字（术语基线 3.5，
 *  2026-12-16）：库里原值「待提交／已提交／已撤回」出「未投递／已投递／已撤回」，与工作台名册同一
 *  显示口径；没登记的值回落原值。只改给模型的上下文，不碰判断。 */
describe('supplier-portrait-analysis — 近期项目投标状态出字', () => {
  const mkSupplier = (submitStatuses: string[]) => ({
    id: 's1', name: '甲公司', enterpriseType: '有限公司', businessScope: '工程施工', creditCode: '91510100MA0',
    legalPerson: '张三', registeredAddress: '成都', status: 'APPROVED', isTemporary: false, tags: [],
    createdAt: new Date('2024-01-01'),
    classification: { name: '施工' },
    classificationLinks: [{ classification: { name: '施工' } }],
    qualifications: [],
    evaluations: [],
    bidSuppliers: submitStatuses.map((submitStatus, i) => ({
      projectId: `p${i}`,
      project: { name: `项目${i}`, projectCode: `P-${i}` },
      submitStatus,
      createdAt: new Date('2026-06-01'),
    })),
    contacts: [],
  });

  const build = (supplier: unknown) => {
    const prisma = { supplier: { findUnique: jest.fn().mockResolvedValue(supplier) } };
    const llm = { chatJson: jest.fn().mockResolvedValue({ overview: '', strengths: [], risks: [], suggestions: [], suitableFor: [], historySummary: '', metrics: [] }) };
    const redis = { get: jest.fn().mockResolvedValue(null), set: jest.fn().mockResolvedValue('OK') };
    const svc = new SupplierPortraitAnalysisService(prisma as any, llm as any, redis as any);
    return { svc, llm };
  };

  it('三个原值分别出「未投递／已投递／已撤回」，未登记的值回落原值；原值不进上下文', async () => {
    const { svc, llm } = build(mkSupplier(['待提交', '已提交', '已撤回', '历史值']));

    await svc.analyze('s1');

    expect(llm.chatJson).toHaveBeenCalledTimes(1);
    const context = JSON.parse((llm.chatJson as jest.Mock).mock.calls[0][1]) as { 近期项目: Array<{ 投标状态: string }> };
    expect(context.近期项目.map((p) => p.投标状态)).toEqual(['未投递', '已投递', '已撤回', '历史值']);
    const raw = (llm.chatJson as jest.Mock).mock.calls[0][1] as string;
    expect(raw).not.toContain('待提交');
    expect(raw).not.toContain('已提交');
  });
});
