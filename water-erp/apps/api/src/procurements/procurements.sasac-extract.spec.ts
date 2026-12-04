import { ProcurementsService } from './procurements.service';

/** 国资监管数据提取（sasacExtract）供应商行——成立日期取供应商档案「企业注册成立日期」
 *  （2026-12-04 用户裁定：关联到 :3005 项目台账 → 国资委监管对接表格的「成立日期」列）。
 *  注册向导按 'YYYY-MM-DD' 入库为 UTC 零点，提取沿与服务内 d() 同款的 UTC 切片（与审批快照口径一致）。 */
describe('ProcurementsService.sasacExtract — 供应商成立日期取档案（2026-12-04）', () => {
  const mk = (suppliers: unknown[], overrides: unknown[] = []) => {
    const prisma: any = {
      procurementRound: { findMany: jest.fn().mockResolvedValue([]) },
      projectManagementItem: { findMany: jest.fn().mockResolvedValue([]) },
      sasacRowOverride: { findMany: jest.fn().mockResolvedValue(overrides) },
      supplier: { findMany: jest.fn().mockResolvedValue(suppliers) },
    };
    return { prisma, service: new ProcurementsService(prisma as any) };
  };
  const row = (over: Record<string, unknown> = {}) => ({
    id: 's1', name: '某公司', creditCode: '915100000000000001', businessScope: '水利工程',
    registeredCapital: '5000', industry: '土木工程建筑业', isTemporary: false, status: 'APPROVED',
    establishedDate: null,
    ...over,
  });

  it('档案有成立日期（UTC 零点）→ foundingDate=YYYY-MM-DD', async () => {
    const { service } = mk([row({ establishedDate: new Date('2016-05-01T00:00:00.000Z') })]);
    const res = await service.sasacExtract();
    expect(res.suppliers[0].foundingDate).toBe('2016-05-01');
  });

  it('档案无成立日期（存量）→ 空串，仍走待补录', async () => {
    const { service } = mk([row({ establishedDate: null })]);
    const res = await service.sasacExtract();
    expect(res.suppliers[0].foundingDate).toBe('');
  });

  it('弹窗手改过的补录值仍覆盖系统值（改写的值必须保存）', async () => {
    const { service } = mk(
      [row({ establishedDate: new Date('2016-05-01T00:00:00.000Z') })],
      [{ table: 'suppliers', rowKey: 's1', values: { foundingDate: '2015-01-01' } }],
    );
    const res = await service.sasacExtract();
    expect(res.suppliers[0].foundingDate).toBe('2015-01-01');
  });
});
