import { ForbiddenException } from '@nestjs/common';
import { SupplierService } from './supplier.service';
import { SupplierLinkService } from './supplier-link.service';

/** 注册终审通过 upsert APPROVED link（多公司归属 2026-10-16）——三级闭环与库归属同事务一致。 */
describe('SupplierService.approve — 终审 upsert company link', () => {
  // 构造实参以实际 SupplierService 构造函数为准（prisma + notification，其余 null）：
  // approve 终审路径还会经 audit→prisma.auditLog.create、recordApproval→
  // buildApprovalSnapshot/prisma.supplierApprovalRecord.create（快照取数需空集合兜底）。
  const buildPrisma = (supplier: any) => ({
    supplier: { findUnique: jest.fn().mockResolvedValue(supplier) },
    user: { findUnique: jest.fn().mockResolvedValue({ id: 'rev-1', role: 'admin', companyId: null }), update: jest.fn() },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    supplierApprovalRecord: { create: jest.fn().mockResolvedValue({}) },
    $transaction: jest.fn(),
  });
  const notification: any = {
    resolveActionable: jest.fn().mockResolvedValue({}),
    create: jest.fn().mockResolvedValue({}),
  };
  const newService = (prisma: any) =>
    new (SupplierService as any)(prisma, notification, null, null, null, null) as SupplierService;

  it('ADMIN 终审通过 → 事务内 upsert APPROVED link（companyId 非空）', async () => {
    const prisma: any = buildPrisma({
      id: 's1', userId: 'u1', companyId: 'co-1', status: 'PENDING', reviewStage: 'ADMIN', name: '甲公司',
      createdAt: new Date('2026-10-16T08:00:00Z'), user: {},
      contacts: [], qualifications: [], bankAccounts: [], performances: [],
    });
    const svc = newService(prisma);
    let linkUpsert: jest.Mock;
    prisma.$transaction.mockImplementation(async (fn: any) => {
      linkUpsert = jest.fn().mockResolvedValue({ id: 'l1' });
      return fn({
        supplier: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        user: { update: jest.fn() },
        supplierCompanyLink: { upsert: linkUpsert },
      });
    });
    await svc.approve('s1', 'rev-1', '同意');
    expect(linkUpsert!).toHaveBeenCalledWith(expect.objectContaining({
      where: { supplierId_companyId: { supplierId: 's1', companyId: 'co-1' } },
      create: expect.objectContaining({ status: 'APPROVED' }),
    }));
  });

  it('companyId 为空（未归属）→ 跳过 link upsert', async () => {
    const prisma: any = buildPrisma({
      id: 's2', userId: 'u2', companyId: null, status: 'PENDING', reviewStage: 'ADMIN', name: '乙',
      createdAt: new Date('2026-10-16T08:00:00Z'), user: {},
      contacts: [], qualifications: [], bankAccounts: [], performances: [],
    });
    const svc = newService(prisma);
    prisma.$transaction.mockImplementation(async (fn: any) => {
      const linkUpsert = jest.fn();
      await fn({ supplier: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) }, user: { update: jest.fn() }, supplierCompanyLink: { upsert: linkUpsert } });
      expect(linkUpsert).not.toHaveBeenCalled();
    });
    await svc.approve('s2', 'rev-1');
  });

  it('终审审计载荷：details 带 stage=ADMIN 与 reason（未填缘由归一 null，不留空串）', async () => {
    const run = async (reason?: string) => {
      const prisma: any = buildPrisma({
        id: 's3', userId: 'u3', companyId: null, status: 'PENDING', reviewStage: 'ADMIN', name: '丙',
        createdAt: new Date('2026-10-16T08:00:00Z'), user: {},
        contacts: [], qualifications: [], bankAccounts: [], performances: [],
      });
      prisma.$transaction.mockImplementation(async (fn: any) => fn({
        supplier: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        user: { update: jest.fn() },
        supplierCompanyLink: { upsert: jest.fn() },
      }));
      await newService(prisma).approve('s3', 'rev-1', reason);
      return prisma.auditLog.create.mock.calls[0][0];
    };
    // 时间轴「终审通过」按 details.stage 细分，同意缘由进 detail 括号
    expect(await run('同意')).toEqual({
      data: { userId: 'rev-1', action: 'SUPPLIER_APPROVED', resourceType: 'supplier', resourceId: 's3', details: { name: '丙', stage: 'ADMIN', reason: '同意' } },
    });
    // admin 终审缘由可选：未填落 null 而非空串（与 recordApproval 及其余审计写点同口径）
    expect((await run()).data.details.reason).toBeNull();
  });
});

/** 审批角标 joins 计数（多公司归属 2026-10-16）——与注册审批同口径：
 *  staff→STAFF 级·本公司；leader→LEADER 级·本公司（+本公司无 staff 时兼 STAFF 级）；
 *  admin→ADMIN 级全部 + 「无 leader 公司」LEADER 级 + 「无 staff 且无 leader 公司」STAFF 级（代审，A 方案同口径）。 */
describe('myPendingReviewCount — joins 计数（多公司归属）', () => {
  const mkPrisma = (over: Record<string, any> = {}): any => ({
    user: { findUnique: jest.fn().mockResolvedValue(over.me ?? { companyId: 'co-2' }), count: jest.fn().mockResolvedValue(over.roleCount ?? 1) },
    supplier: { count: jest.fn().mockResolvedValue(0) },
    supplierChangeRecord: { count: jest.fn().mockResolvedValue(0) },
    passwordResetRequest: { count: jest.fn().mockResolvedValue(0) },
    supplierCompanyLink: { count: jest.fn().mockResolvedValue(over.joins ?? 3) },
  });
  // SupplierService 构造实参（prisma, notification, redis, llm, verification, companyScope）——myPendingReviewCount 仅用 prisma
  const newService = (prisma: any) => new (SupplierService as any)(prisma, null, null, null, null, null);

  it('staff：本公司 STAFF 级申请计数', async () => {
    const prisma = mkPrisma();
    const svc = newService(prisma);
    const r = await svc.myPendingReviewCount({ sub: 'u1', role: 'staff', username: 'x' } as any);
    expect(r).toEqual({ registration: 0, changes: 0, resets: 0, joins: 3 });
    expect(prisma.supplierCompanyLink.count).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ reviewStage: { in: ['STAFF'] }, companyId: 'co-2' }),
    }));
  });

  it('supplier 角色：无审批待办，joins=0 且不查 link 表', async () => {
    const prisma: any = { supplierCompanyLink: { count: jest.fn() } };
    const svc = newService(prisma);
    const r = await svc.myPendingReviewCount({ sub: 'u1', role: 'supplier', username: 'x' } as any);
    expect(r.joins).toBe(0);
    expect(prisma.supplierCompanyLink.count).not.toHaveBeenCalled();
  });

  it('leader：LEADER 级 + 本公司无 staff 时兼计 STAFF 级', async () => {
    const prisma = mkPrisma({ roleCount: 0, joins: 4 }); // user.count=0 → 本公司无在编 staff
    const svc = newService(prisma);
    const r = await svc.myPendingReviewCount({ sub: 'u1', role: 'leader', username: 'x' } as any);
    expect(r).toEqual({ registration: 0, changes: 0, resets: 0, joins: 4 });
    expect(prisma.supplierCompanyLink.count).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ reviewStage: { in: ['LEADER', 'STAFF'] }, companyId: 'co-2' }),
    }));
  });

  it('admin：仅终审件（2026-11-20 禁代审——推翻 A 方案三批口径；LEAVE_PENDING 一并计入）', async () => {
    const prisma = mkPrisma({ joins: 7 });
    const svc = newService(prisma);
    const r = await svc.myPendingReviewCount({ sub: 'adm', role: 'admin', username: 'a' } as any);
    expect(r).toEqual({ registration: 0, changes: 0, resets: 0, joins: 7 });
    expect(prisma.supplierCompanyLink.count).toHaveBeenCalledTimes(1);
    const where = (prisma.supplierCompanyLink.count as jest.Mock).mock.calls[0][0].where;
    expect(where.status).toEqual({ in: ['PENDING', 'LEAVE_PENDING'] });
    expect(where.reviewStage).toBe('ADMIN');
    expect(where.AND).toBeUndefined();
  });
});

/** SupplierLinkService 退库轨（2026-11-10）：申请/审批/驳回的状态机与主归属改挂。 */
describe('SupplierLinkService — 退库轨状态机', () => {
  const mkLink = (over: Record<string, any> = {}) => ({
    id: 'l1', supplierId: 's1', companyId: 'co-b', status: 'APPROVED', reviewStage: null,
    note: null, rejectReason: null, appliedAt: null,
    supplier: { id: 's1', name: '甲公司', userId: 'u1', companyId: 'co-b' },
    company: { name: 'B公司' },
    ...over,
  });
  const mkPrisma = (over: Record<string, any> = {}): any => ({
    supplier: {
      findUnique: jest.fn().mockResolvedValue(over.supplier
        ?? { id: 's1', name: '甲公司', companyId: 'co-a', status: 'APPROVED', isTemporary: false, userId: 'u1' }),
      update: jest.fn().mockResolvedValue({}),
    },
    company: { findUnique: jest.fn().mockResolvedValue({ id: 'co-b', name: 'B公司' }) },
    user: {
      findUnique: jest.fn().mockResolvedValue(over.reviewer ?? { id: 'rev', role: 'admin', companyId: null }),
      findMany: jest.fn().mockResolvedValue([{ id: 'approver-1' }]), // 初审审批人（通知收件人）
      count: jest.fn().mockResolvedValue(0), // 在编探测（leader 代初审判定：公司无在编 staff）
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    supplierCompanyLink: {
      findUnique: jest.fn().mockResolvedValue(over.link ?? null),
      findFirst: jest.fn().mockResolvedValue(over.nextPrimary ?? null),
      create: jest.fn().mockResolvedValue({ id: 'l-new' }),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  });
  const notification: any = { create: jest.fn().mockResolvedValue({}), sendToUser: jest.fn().mockResolvedValue({}), resolveActionable: jest.fn().mockResolvedValue({}) };
  const newSvc = (prisma: any) => new (SupplierLinkService as any)(prisma, notification, null);

  it('applyLeave：APPROVED → LEAVE_PENDING（初审级起，乐观锁 where status=APPROVED）+ 通知初审审批人', async () => {
    const prisma = mkPrisma({ link: mkLink() });
    const svc = newSvc(prisma);
    const r = await svc.applyLeave('u1', { companyId: 'co-b', note: '业务调整' });
    expect(r).toEqual({ id: 'l1' });
    expect(prisma.supplierCompanyLink.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'l1', status: 'APPROVED' },
      data: expect.objectContaining({ status: 'LEAVE_PENDING', reviewStage: 'STAFF', rejectReason: null }),
    }));
    expect(notification.create).toHaveBeenCalledWith(expect.objectContaining({
      title: expect.stringContaining('退出'),
    }));
  });

  it('applyLeave：无行 → LINK_NOT_FOUND；LEAVE_PENDING 再申 → LINK_PENDING_EXISTS；非在库 → INVALID_STATUS', async () => {
    const svc0 = newSvc(mkPrisma({ link: null }));
    await expect(svc0.applyLeave('u1', { companyId: 'co-b' })).rejects.toMatchObject({ response: { code: 'LINK_NOT_FOUND' } });

    const svc1 = newSvc(mkPrisma({ link: mkLink({ status: 'LEAVE_PENDING', reviewStage: 'STAFF' }) }));
    await expect(svc1.applyLeave('u1', { companyId: 'co-b' })).rejects.toMatchObject({ response: { code: 'LINK_PENDING_EXISTS' } });

    const svc2 = newSvc(mkPrisma({ link: mkLink({ status: 'DISABLED' }) }));
    await expect(svc2.applyLeave('u1', { companyId: 'co-b' })).rejects.toMatchObject({ response: { code: 'INVALID_STATUS' } });
  });

  it('applyLeave：乐观锁兜底——findUnique 与 updateMany 间隙状态被并发变更（count=0）→ INVALID_STATUS', async () => {
    const prisma = mkPrisma({ link: mkLink() });
    prisma.supplierCompanyLink.updateMany.mockResolvedValue({ count: 0 }); // 并发：他请求先改走该行
    notification.create.mockClear(); // describe 级共享 mock，清掉前序用例调用
    const svc = newSvc(prisma);
    await expect(svc.applyLeave('u1', { companyId: 'co-b' })).rejects.toMatchObject({
      response: { code: 'INVALID_STATUS', error: expect.stringContaining('刷新') },
    });
    // 状态被并发吃掉后不得再发审批通知
    expect(notification.create).not.toHaveBeenCalled();
  });

  it('apply（加入）：WITHDRAWN 行复用 → PENDING 重走三级（退库后重新加入路径）', async () => {
    const prisma = mkPrisma({ link: mkLink({ status: 'WITHDRAWN' }) });
    const svc = newSvc(prisma);
    const r = await svc.apply('u1', { companyName: 'B公司' });
    expect(r).toEqual({ id: 'l1' });
    expect(prisma.supplierCompanyLink.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'l1' },
      data: expect.objectContaining({ status: 'PENDING', reviewStage: 'STAFF' }),
    }));
  });

  it('rejectLink（退库驳回）：状态回 APPROVED、reviewStage 清空、通知「仍在库」', async () => {
    const prisma = mkPrisma({
      link: mkLink({ status: 'LEAVE_PENDING', reviewStage: 'STAFF' }),
      reviewer: { id: 'rev', role: 'staff', companyId: 'co-b' }, // 初审级驳回归同公司 staff（2026-11-20 admin 禁代审）
    });
    const svc = newSvc(prisma);
    await svc.rejectLink('l1', 'rev', '业务未结算');
    expect(prisma.supplierCompanyLink.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'l1', status: 'LEAVE_PENDING', reviewStage: 'STAFF' },
      data: expect.objectContaining({ status: 'APPROVED', reviewStage: null, rejectReason: '业务未结算' }),
    }));
    expect(notification.create).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining('仍在其供应商库中'),
    }));
  });

  it('approveLink（退库终审）：→ WITHDRAWN；退主归属 → 主归属改挂其他在库公司', async () => {
    const nextPrimary = { companyId: 'co-c', company: { name: 'C公司' } };
    // supplier.companyId=co-b（=link.companyId，主归属被退）
    const prisma = mkPrisma({
      link: mkLink({ status: 'LEAVE_PENDING', reviewStage: 'ADMIN' }),
      supplier: { id: 's1', name: '甲公司', companyId: 'co-b', status: 'APPROVED', isTemporary: false, userId: 'u1' },
      nextPrimary,
    });
    const svc = newSvc(prisma);
    const r = await svc.approveLink('l1', 'rev');
    expect(r).toEqual({ success: true, stage: 'DONE' });
    expect(prisma.supplierCompanyLink.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'WITHDRAWN', reviewStage: null }),
    }));
    expect(prisma.supplier.update).toHaveBeenCalledWith({
      where: { id: 's1' },
      data: { companyId: 'co-c', companyName: 'C公司' },
    });
  });

  it('approveLink（退库终审）：退非主归属 → 不动 supplier（主归属保持）；无其他在库 → 置空', async () => {
    // link 内嵌 supplier.companyId=co-a ≠ link.companyId=co-b → 不触发改挂（判定源=include 的 link.supplier）
    const prisma = mkPrisma({
      link: mkLink({ status: 'LEAVE_PENDING', reviewStage: 'ADMIN', supplier: { id: 's1', name: '甲公司', userId: 'u1', companyId: 'co-a' } }),
      nextPrimary: null,
    });
    const svc = newSvc(prisma);
    await svc.approveLink('l1', 'rev');
    expect(prisma.supplier.update).not.toHaveBeenCalled();

    // 主归属被退且无其他在库 → companyId/companyName 置空（零归属账号由登录闸兜底）
    const prisma2 = mkPrisma({
      link: mkLink({ status: 'LEAVE_PENDING', reviewStage: 'ADMIN' }),
      supplier: { id: 's1', name: '甲公司', companyId: 'co-b', status: 'APPROVED', isTemporary: false, userId: 'u1' },
      nextPrimary: null,
    });
    await newSvc(prisma2).approveLink('l1', 'rev');
    expect(prisma2.supplier.update).toHaveBeenCalledWith({
      where: { id: 's1' },
      data: { companyId: null, companyName: null },
    });
  });
});

/** checkDuplicate registeredElsewhere（多公司归属 2026-10-16）——防公开端点枚举：只回布尔，不回公司名。 */
describe('checkDuplicate — companyId/registeredElsewhere（防枚举：不回传公司名）', () => {
  // SupplierService 构造实参（prisma, notification, redis, llm, verification, companyScope）——checkDuplicate 仅用 prisma
  const newService = (prisma: any) => new (SupplierService as any)(prisma, null, null, null, null, null);

  it('他司 APPROVED、本公司无 link → registeredElsewhere=true', async () => {
    const prisma: any = {
      supplier: { findFirst: jest.fn().mockResolvedValue({ id: 's1', status: 'APPROVED' }) },
      company: { findUnique: jest.fn().mockResolvedValue({ id: 'co-mine', name: '本公司' }) },
      supplierCompanyLink: { findUnique: jest.fn().mockResolvedValue(null) },
      supplierContact: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const svc = newService(prisma);
    const r = await svc.checkDuplicate({ creditCode: '91510000MA62K5XX0X', companyId: 'co-mine' });
    expect(r.creditCode).toBe(true);
    expect(r.registeredElsewhere).toBe(true);
  });

  it('本公司已有 APPROVED link → registeredElsewhere=false', async () => {
    const prisma: any = {
      supplier: { findFirst: jest.fn().mockResolvedValue({ id: 's1', status: 'APPROVED' }) },
      company: { findUnique: jest.fn().mockResolvedValue({ id: 'co-mine', name: '本公司' }) },
      supplierCompanyLink: { findUnique: jest.fn().mockResolvedValue({ id: 'l1', status: 'APPROVED' }) },
      supplierContact: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const svc = newService(prisma);
    const r = await svc.checkDuplicate({ creditCode: '91510000MA62K5XX0X', companyId: 'co-mine' });
    expect(r.registeredElsewhere).toBe(false);
  });
});

/** get/revealField 越权判定（多公司归属 2026-10-16）——任一 APPROVED/DISABLED link 在视野 或 主归属
 *  在视野即放行（未回填窗口兜底）；无交集复用 assertInScope 的 403 COMPANY_SCOPE_FORBIDDEN。
 *  DISABLED 也放行（终审 I2 2026-10-19）：本公司停用 link 后详情页仍可达——「恢复」按钮不悬空；
 *  库可见性（列表）仍 APPROVED-only。 */
describe('get/revealField — link 视野越权判定（多公司归属）', () => {
  const scopeSvc: any = {
    resolveScope: async () => ({ all: false, companyIds: ['co-2'] }),
    assertInScope: (id: string | null, s: any) => {
      if (!s.all && (id == null || !s.companyIds.includes(id))) {
        throw new ForbiddenException({ error: '该数据不属于本公司，无权访问', code: 'COMPANY_SCOPE_FORBIDDEN' });
      }
    },
  };
  // SupplierService 构造实参（prisma, notification, redis, llm, verification, companyScope）——
  // companyScope 用注入覆盖；supplier 命中时 notification 不触达可为 null。
  // get() 返回形状依赖 include 关系（user/contacts/bankAccounts/changeRecords），mock 补空集合。
  const newService = (prisma: any) => {
    const svc: any = new (SupplierService as any)(prisma, null, null, null, null, null);
    svc['companyScope'] = scopeSvc;
    return svc as SupplierService;
  };
  const actor = { sub: 'u2', role: 'staff', username: 'x' } as any;

  it('get：主归属他司但存在本公司 APPROVED link → 放行', async () => {
    const prisma: any = {
      supplier: { findUnique: jest.fn().mockResolvedValue({ id: 's1', companyId: 'co-1', userId: 'u1', user: null, contacts: [], bankAccounts: [], changeRecords: [], createdAt: new Date('2026-01-01T00:00:00Z') }), count: jest.fn().mockResolvedValue(0) },
      supplierCompanyLink: { findMany: jest.fn().mockResolvedValue([{ id: 'l1' }]) },
      // 夹具追平 2026-10-22：get() 新增入库时刻（approvalRecord.findFirst）与编号重编（company.findUnique+supplier.count）
      supplierApprovalRecord: { findFirst: jest.fn().mockResolvedValue(null) },
      company: { findUnique: jest.fn().mockResolvedValue({ code: 'CO' }) },
    };
    const svc = newService(prisma);
    await expect(svc.get('s1', actor)).resolves.toBeTruthy();
    expect(prisma.supplierCompanyLink.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { supplierId: 's1', companyId: { in: ['co-2'] }, status: { in: ['APPROVED', 'DISABLED'] } },
      take: 1,
    }));
  });

  it('get（I2）：本公司 link 为 DISABLED → 放行——停用后详情可达，「恢复」按钮不悬空', async () => {
    const prisma: any = {
      supplier: { findUnique: jest.fn().mockResolvedValue({ id: 's1', companyId: 'co-1', userId: 'u1', user: null, contacts: [], bankAccounts: [], changeRecords: [], createdAt: new Date('2026-01-01T00:00:00Z') }), count: jest.fn().mockResolvedValue(0) },
      supplierCompanyLink: { findMany: jest.fn().mockResolvedValue([{ id: 'l1', status: 'DISABLED' }]) },
      // 夹具追平 2026-10-22：get() 新增入库时刻（approvalRecord.findFirst）与编号重编（company.findUnique+supplier.count）
      supplierApprovalRecord: { findFirst: jest.fn().mockResolvedValue(null) },
      company: { findUnique: jest.fn().mockResolvedValue({ code: 'CO' }) },
    };
    const svc = newService(prisma);
    await expect(svc.get('s1', actor)).resolves.toBeTruthy();
    expect(prisma.supplierCompanyLink.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { supplierId: 's1', companyId: { in: ['co-2'] }, status: { in: ['APPROVED', 'DISABLED'] } },
      take: 1,
    }));
  });

  it('get：无任何视野交集 → 403 COMPANY_SCOPE_FORBIDDEN', async () => {
    const prisma: any = {
      supplier: { findUnique: jest.fn().mockResolvedValue({ id: 's1', companyId: 'co-1', userId: 'u1', user: null, contacts: [], bankAccounts: [], changeRecords: [] }) },
      supplierCompanyLink: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const svc = newService(prisma);
    await expect(svc.get('s1', actor)).rejects.toMatchObject({ response: { code: 'COMPANY_SCOPE_FORBIDDEN' } });
  });

  it('revealField：主归属他司但存在本公司 APPROVED link → 放行（同口径闸门）', async () => {
    const prisma: any = {
      supplier: { findUnique: jest.fn().mockResolvedValue({ id: 's1', companyId: 'co-1', userId: 'u1', user: null, contacts: [], bankAccounts: [], changeRecords: [], createdAt: new Date('2026-01-01T00:00:00Z') }), count: jest.fn().mockResolvedValue(0) },
      supplierCompanyLink: { findMany: jest.fn().mockResolvedValue([{ id: 'l1' }]) },
      // 夹具追平 2026-10-22：get() 新增入库时刻（approvalRecord.findFirst）与编号重编（company.findUnique+supplier.count）
      supplierApprovalRecord: { findFirst: jest.fn().mockResolvedValue(null) },
      company: { findUnique: jest.fn().mockResolvedValue({ code: 'CO' }) },
      sensitiveAccessLog: { create: jest.fn().mockResolvedValue({}) },
    };
    const svc = newService(prisma);
    const r = await svc.revealField('s1', { entity: 'supplier', field: 'legalPersonIdCard' }, actor);
    expect(r).toMatchObject({ entity: 'supplier', targetId: 's1', field: 'legalPersonIdCard', value: null });
  });
});
