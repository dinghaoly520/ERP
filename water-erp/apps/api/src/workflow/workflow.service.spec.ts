import { WorkflowService, type WorkflowItem } from './workflow.service';

/** C1 流程中心：五源审批只读聚合（注册/密码×2/资料变更/供应商变更） */
describe('WorkflowService（C1 统一流程中心）', () => {
  const mk = (prisma: any) => new WorkflowService(prisma);

  it('admin 可见全部五源，按提交时间倒序合并', async () => {
    const t0 = new Date('2026-08-26T08:00:00Z');
    const t1 = new Date('2026-08-26T09:00:00Z');
    const prisma = {
      supplier: { findMany: jest.fn().mockResolvedValue([{ id: 's1', name: '蜀通岩土', createdAt: t1 }]) },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 'u1', username: 'tmp-01', displayName: '临时账号', createdAt: t0 }]) }, // internal_registration 源（R6-3）
      passwordChangeRequest: { findMany: jest.fn().mockResolvedValue([{ id: 'p1', requestedAt: t0, user: { displayName: '张三' } }]) },
      passwordResetRequest: { findMany: jest.fn().mockResolvedValue([]) },
      profileChangeRequest: { findMany: jest.fn().mockResolvedValue([]) },
      supplierChangeRecord: { findMany: jest.fn().mockResolvedValue([{ id: 'c1', fieldName: 'legalPerson', fieldLabel: '法定代表人', createdAt: t1, supplier: { name: '华西物资' } }]) },
    };
    const items = await mk(prisma).pending('admin');
    expect(items.map(i => i.source)).toEqual(['supplier_registration', 'supplier_change', 'internal_registration', 'password_change']); // 时间倒序稳定排序：t1 组在前
    // 供应商注册 deepLink 指向审批中心（R6-3：原 /admin/accounts 死胡同）
    expect(items[0].deepLink).toBe('/supplier/approval');
    expect(items[1].title).toContain('法定代表人');
    expect(items.every(i => i.deepLink && i.category && i.status === 'PENDING')).toBe(true);
  });

  it('staff 不见 admin 专属源（注册/密码/资料变更），仍见供应商变更', async () => {
    const prisma = {
      supplier: { findMany: jest.fn() },
      user: { findMany: jest.fn() },
      passwordChangeRequest: { findMany: jest.fn() },
      passwordResetRequest: { findMany: jest.fn() },
      profileChangeRequest: { findMany: jest.fn() },
      supplierChangeRecord: { findMany: jest.fn().mockResolvedValue([{ id: 'c1', fieldName: 'bank', fieldLabel: '开户行', createdAt: new Date(), supplier: { name: '华西物资' } }]) },
    };
    const items = await mk(prisma).pending('staff');
    expect(items.map(i => i.source)).toEqual(['supplier_change']);
    expect(prisma.supplier.findMany).not.toHaveBeenCalled();
    expect(prisma.passwordChangeRequest.findMany).not.toHaveBeenCalled();
  });

  it('忘记密码重置件按账号类型指路：供应商账号去供应商审批中心，其余去账号管理·安全审批', async () => {
    const t0 = new Date('2026-08-26T08:00:00Z');
    const t1 = new Date('2026-08-26T09:00:00Z');
    const prisma: any = {
      supplier: { findMany: jest.fn().mockResolvedValue([]) },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      passwordChangeRequest: { findMany: jest.fn().mockResolvedValue([]) },
      profileChangeRequest: { findMany: jest.fn().mockResolvedValue([]) },
      supplierChangeRecord: { findMany: jest.fn().mockResolvedValue([]) },
      // 管理端入口只收内部账号的申请、供应商入口只收供应商账号的——各指各的页面，否则点进死胡同
      passwordResetRequest: { findMany: jest.fn().mockResolvedValue([
        { id: 'r-sup', requestedAt: t1, requestedUsername: '某供应商', applicantName: '某供应商', matchedUser: { role: 'supplier' } },
        { id: 'r-int', requestedAt: t0, requestedUsername: 'cgzx05', applicantName: '彭强', matchedUser: { role: 'staff' } },
        { id: 'r-legacy', requestedAt: t0, requestedUsername: '旧账号', applicantName: null, matchedUser: null },
      ]) },
    };

    const items = await mk(prisma).pending('admin');

    expect(items.filter((i: WorkflowItem) => i.source === 'password_reset').map((i: WorkflowItem) => [i.sourceId, i.deepLink])).toEqual([
      ['r-sup', '/supplier/approval?requestId=r-sup'],
      ['r-int', '/admin/accounts?tab=password&requestId=r-int'],
      ['r-legacy', '/admin/accounts?tab=password&requestId=r-legacy'],
    ]);
    expect(prisma.passwordResetRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({
      include: { matchedUser: { select: { role: true } } },
    }));
  });

  it('mine 只返回本人发起的申请并带状态', async () => {
    const prisma = {
      passwordChangeRequest: { findMany: jest.fn().mockResolvedValue([{ id: 'p1', requestedAt: new Date(), status: 'PENDING', user: { displayName: '张三' } }]) },
      profileChangeRequest: { findMany: jest.fn().mockResolvedValue([{ id: 'f1', requestedAt: new Date(), status: 'REJECTED', payload: { phone: '13800000000' }, user: { displayName: '张三' } }]) },
    };
    const items = await mk(prisma).mine('u1');
    expect(prisma.passwordChangeRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: 'u1' } }));
    expect(items).toHaveLength(2);
    expect(items.find(i => i.source === 'profile_change')?.status).toBe('REJECTED');
  });

  it('done 聚合各源已处理记录并按处理时间倒序', async () => {
    const d0 = new Date('2026-08-25T10:00:00Z');
    const d1 = new Date('2026-08-26T10:00:00Z');
    const prisma = {
      registrationReview: { findMany: jest.fn().mockResolvedValue([{ id: 'r1', username: 'SUP-9', displayName: '新供应商', decision: 'REJECTED', reviewedAt: d1 }]) },
      passwordChangeRequest: { findMany: jest.fn().mockResolvedValue([{ id: 'p1', requestedAt: d0, reviewedAt: d0, status: 'APPROVED', user: { displayName: '张三' } }]) },
      passwordResetRequest: { findMany: jest.fn().mockResolvedValue([]) },
      profileChangeRequest: { findMany: jest.fn().mockResolvedValue([]) },
      supplierChangeRecord: { findMany: jest.fn().mockResolvedValue([{ id: 'c1', fieldName: 'bank', fieldLabel: '开户行', createdAt: d0, reviewedAt: d0, status: 'APPROVED', supplier: { name: '华西' } }]) },
    };
    const items = await mk(prisma).done();
    expect(items[0].source).toBe('internal_registration'); // RegistrationReview=管理端账号注册（R6-3 语义修正）
    expect(items.map(i => i.status)).not.toContain('PENDING');
  });

  it('已办的重置件同样按账号类型指路（供应商账号不在账号管理·安全审批里，指过去是死胡同）', async () => {
    const t0 = new Date('2026-08-26T10:00:00Z');
    const prisma: any = {
      registrationReview: { findMany: jest.fn().mockResolvedValue([]) },
      passwordChangeRequest: { findMany: jest.fn().mockResolvedValue([]) },
      profileChangeRequest: { findMany: jest.fn().mockResolvedValue([]) },
      supplierChangeRecord: { findMany: jest.fn().mockResolvedValue([]) },
      passwordResetRequest: { findMany: jest.fn().mockResolvedValue([
        { id: 'r-sup', requestedAt: t0, reviewedAt: t0, status: 'APPROVED', requestedUsername: '某供应商', matchedUser: { role: 'supplier' } },
        { id: 'r-int', requestedAt: t0, reviewedAt: t0, status: 'REJECTED', requestedUsername: 'cgzx05', matchedUser: { role: 'staff' } },
      ]) },
    };

    const items = await mk(prisma).done();

    expect(items.filter((i: WorkflowItem) => i.source === 'password_reset').map((i: WorkflowItem) => [i.sourceId, i.deepLink])).toEqual([
      ['r-sup', '/supplier/approval'],
      ['r-int', '/admin/accounts'],
    ]);
    expect(prisma.passwordResetRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({
      include: { matchedUser: { select: { role: true } } },
    }));
  });
});
