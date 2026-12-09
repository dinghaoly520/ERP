import { TenderWriteService } from './tender-write.service';

/**
 * 公告/中标通知书导出落款公司（2026-12-08）：项目绑定场景按 PMI 归属公司解析，
 * 无项目上下文维持登录人公司——采购中心经办（全部归属设计院）为各需求公司
 * 编制文书时，落款此前恒为登录人公司，与项目归属对不上。
 */
describe('导出落款公司解析（项目归属优先）', () => {
  let service: TenderWriteService;

  const mockPrisma = {
    user: { findUnique: jest.fn() },
    company: { findUnique: jest.fn() },
    projectManagementItem: { findUnique: jest.fn() },
  };

  beforeEach(() => {
    service = new TenderWriteService({} as any, {} as any, mockPrisma as any);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('带 pmiProjectId：PMI 归属快照（companyName）优先', async () => {
    mockPrisma.projectManagementItem.findUnique.mockResolvedValue({
      companyName: '四川水发建设有限公司',
      companyId: 'co-js',
    });

    const name = await (service as any).resolveOwnerCompanyForExport(
      { sub: 'u1' },
      'pmi-1',
    );

    expect(name).toBe('四川水发建设有限公司');
    expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
  });

  it('快照缺失回退 companyId → 公司主数据名', async () => {
    mockPrisma.projectManagementItem.findUnique.mockResolvedValue({
      companyName: null,
      companyId: 'co-tz',
    });
    mockPrisma.company.findUnique.mockResolvedValue({ name: '四川水发投资有限公司' });

    const name = await (service as any).resolveOwnerCompanyForExport(
      { sub: 'u1' },
      'pmi-1',
    );

    expect(name).toBe('四川水发投资有限公司');
  });

  it('PMI 不存在或无归属：回退登录人公司（独立编写口径不变）', async () => {
    mockPrisma.projectManagementItem.findUnique.mockResolvedValue(null);
    mockPrisma.user.findUnique.mockResolvedValue({
      company: '四川水发勘测设计研究有限公司',
      companyId: 'co-sjy',
    });

    const miss = await (service as any).resolveOwnerCompanyForExport(
      { sub: 'u1' },
      'pmi-404',
    );
    expect(miss).toBe('四川水发勘测设计研究有限公司');

    // PMI 存在但无快照无归属同样回退
    mockPrisma.projectManagementItem.findUnique.mockResolvedValue({
      companyName: null,
      companyId: null,
    });
    const noOwner = await (service as any).resolveOwnerCompanyForExport(
      { sub: 'u1' },
      'pmi-1',
    );
    expect(noOwner).toBe('四川水发勘测设计研究有限公司');
  });

  it('无 pmiProjectId：维持登录人公司解析', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      company: null,
      companyId: 'co-js',
    });
    mockPrisma.company.findUnique.mockResolvedValue({ name: '四川水发建设有限公司' });

    const name = await (service as any).resolveOwnerCompanyForExport(
      { sub: 'u1' },
      undefined,
    );

    expect(name).toBe('四川水发建设有限公司');
    expect(mockPrisma.projectManagementItem.findUnique).not.toHaveBeenCalled();
  });
});
