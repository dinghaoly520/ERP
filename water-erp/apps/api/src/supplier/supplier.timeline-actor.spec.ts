import { SupplierService } from './supplier.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { VerificationService } from '../verification/verification.service';
import { LlmService } from '../local-ai/llm.service';
import { CompanyScopeService } from '../company/company-scope';

/**
 * 供应商全行为时间轴（2026-12-10，spec docs/superpowers/specs/2026-12-10-supplier-timeline-actor-design.md）：
 * 审批类事件必须带审批人（actor 结构化栏，用户裁定「不能只记录节点和时间」）；
 * 撤回注册不再被白名单跳过；评价人迁 actor 栏；水叮当访问留痕等非生命周期审计仍被过滤。
 */
describe('SupplierService.getSupplierTimeline——审批人与行为补全', () => {
  let service: SupplierService;
  let prisma: any;

  const baseSupplier = {
    id: 's1', name: '测试供应商', status: 'APPROVED',
    createdAt: new Date('2026-06-13T10:57:00Z'), updatedAt: new Date('2026-08-12T07:29:00Z'),
    isTemporary: false, industry: null,
  };

  async function make() {
    // 全模型 mock 一次备齐（Task 2/3 的查询渐进落地，未调用的 mock 无害）
    prisma = {
      supplier: { findUnique: jest.fn().mockResolvedValue(baseSupplier) },
      auditLog: { findMany: jest.fn().mockResolvedValue([]) },
      supplierEvaluation: { findMany: jest.fn().mockResolvedValue([]) },
      bidSupplier: { findMany: jest.fn().mockResolvedValue([]) },
      // 绩效评价的 projectId 为裸列（无 @relation）——项目名经 bidProject 按 id 另查
      bidProject: { findMany: jest.fn().mockResolvedValue([]) },
      supplierChangeRecord: { findMany: jest.fn().mockResolvedValue([]) },
      supplierCompanyLink: { findMany: jest.fn().mockResolvedValue([]) },
      company: { findMany: jest.fn().mockResolvedValue([]) },
      supplierBidIntent: { findMany: jest.fn().mockResolvedValue([]) },
      supplierBidSubmission: { findMany: jest.fn().mockResolvedValue([]) },
      bidQuote: { findMany: jest.fn().mockResolvedValue([]) },
      bidEvaluationResult: { findMany: jest.fn().mockResolvedValue([]) },
      awardLetterDelivery: { findMany: jest.fn().mockResolvedValue([]) },
      invitationRsvpLog: { findMany: jest.fn().mockResolvedValue([]) },
      bidClarification: { findMany: jest.fn().mockResolvedValue([]) },
      supplierObjection: { findMany: jest.fn().mockResolvedValue([]) },
      supplierBidNoShow: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const { Test } = await import('@nestjs/testing');
    const module = await Test.createTestingModule({
      providers: [
        { provide: CompanyScopeService, useValue: { resolveScope: jest.fn().mockResolvedValue({ all: true }), filter: jest.fn().mockReturnValue({}), assertInScope: jest.fn(), stampFor: jest.fn().mockResolvedValue({}) } },
        SupplierService,
        { provide: PrismaService, useValue: prisma },
        { provide: NotificationService, useValue: { create: jest.fn().mockResolvedValue({}), sendToRole: jest.fn(), sendToUser: jest.fn(), resolveActionable: jest.fn().mockResolvedValue({}) } },
        { provide: 'REDIS_CLIENT', useValue: {} },
        { provide: LlmService, useValue: {} },
        { provide: VerificationService, useValue: {} },
      ],
    }).compile();
    service = module.get(SupplierService);
  }

  it('审批事件带 actor（displayName+role），缘由仍进 detail 括号', async () => {
    await make();
    (prisma.auditLog.findMany as jest.Mock).mockResolvedValue([
      { action: 'SUPPLIER_REVIEW_PASSED_STAFF', details: { name: '测试供应商', reason: '资料齐全', nextStage: 'LEADER' }, createdAt: new Date('2026-11-28T06:32:00Z'), userId: 'u1', user: { displayName: '张三', role: 'staff' } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    const ev = r.events.find(e => e.type === 'SUPPLIER_REVIEW_PASSED_STAFF');
    expect(ev).toBeTruthy();
    expect(ev!.label).toBe('初审通过');
    expect(ev!.actor).toEqual({ name: '张三', role: 'staff' });
    expect(ev!.detail).toContain('（资料齐全）');
  });

  it('终审通过按 stage 细分；存量无 stage 仍「审核通过」', async () => {
    await make();
    (prisma.auditLog.findMany as jest.Mock).mockResolvedValue([
      { action: 'SUPPLIER_APPROVED', details: { name: 'x', stage: 'ADMIN', reason: '同意' }, createdAt: new Date('2026-11-30T02:00:00Z'), userId: 'u1', user: { displayName: '管理员甲', role: 'admin' } },
      { action: 'SUPPLIER_APPROVED', details: { name: 'x' }, createdAt: new Date('2026-07-01T02:00:00Z'), userId: 'u1', user: { displayName: '管理员甲', role: 'admin' } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    const labels = r.events.filter(e => e.type === 'SUPPLIER_APPROVED').map(e => e.label);
    // 时间轴按时间升序：存量无 stage 行（7 月）在前、三级终审行（11 月）在后
    expect(labels).toEqual(['审核通过', '终审通过']);
  });

  it('撤回注册不再被跳过；供应商自身动作不带 actor', async () => {
    await make();
    (prisma.auditLog.findMany as jest.Mock).mockResolvedValue([
      { action: 'SUPPLIER_WITHDRAWN', details: { name: '测试供应商', withdrawCount: 1 }, createdAt: new Date('2026-07-01T00:00:00Z'), userId: 'u-sup', user: { displayName: '测试供应商', role: 'supplier' } },
      { action: 'SUPPLIER_RESUBMITTED', details: { name: '测试供应商', note: '补正提交' }, createdAt: new Date('2026-07-02T00:00:00Z'), userId: 'u-sup', user: { displayName: '测试供应商', role: 'supplier' } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    const wd = r.events.find(e => e.type === 'SUPPLIER_WITHDRAWN');
    expect(wd).toBeTruthy();
    expect(wd!.label).toBe('撤回注册申请');
    expect(wd!.detail).toContain('自行撤回');
    expect(wd!.actor).toBeUndefined();
    expect(r.events.find(e => e.type === 'SUPPLIER_RESUBMITTED')!.actor).toBeUndefined();
  });

  it('评价人迁 actor 栏：detail=关联项目名，无项目则「综合履约评价」', async () => {
    await make();
    // SupplierEvaluation.projectId 为裸列（无 @relation）：项目名按 id 另查——mock 行给 projectId，不给 project
    (prisma.supplierEvaluation.findMany as jest.Mock).mockResolvedValue([
      { finalGrade: 'A', createdAt: new Date('2026-08-12T07:29:00Z'), projectId: 'p1', evaluator: { displayName: '王五', role: 'leader' } },
      { finalGrade: 'B', createdAt: new Date('2026-09-12T07:29:00Z'), projectId: null, evaluator: { displayName: '赵六', role: 'staff' } },
    ]);
    (prisma.bidProject.findMany as jest.Mock).mockResolvedValue([{ id: 'p1', name: 'XX闸门采购' }]);
    const r = await service.getSupplierTimeline('s1');
    const evals = r.events.filter(e => e.label === '绩效评价');
    expect(evals).toHaveLength(2);
    expect(evals[0].detail).toBe('XX闸门采购');
    expect(evals[0].actor).toEqual({ name: '王五', role: 'leader' });
    expect(evals[1].detail).toBe('综合履约评价');
    expect(prisma.bidProject.findMany).toHaveBeenCalledWith({ where: { id: { in: ['p1'] } }, select: { id: true, name: true } });
  });

  it('水叮当访问留痕（中文 action）仍被过滤', async () => {
    await make();
    (prisma.auditLog.findMany as jest.Mock).mockResolvedValue([
      { action: '水叮当明文查看供应商联系人', details: { via: 'assistant-supplier-detail' }, createdAt: new Date('2026-12-01T00:00:00Z'), userId: 'u1', user: { displayName: '张三', role: 'staff' } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    expect(r.events.some(e => e.type === '水叮当明文查看供应商联系人')).toBe(false);
  });

  it('恢复事件 from 状态枚举中文化（不裸出 DISABLED）', async () => {
    await make();
    (prisma.auditLog.findMany as jest.Mock).mockResolvedValue([
      { action: 'SUPPLIER_RESTORED', details: { name: 'x', from: 'DISABLED', reason: '整改完成' }, createdAt: new Date('2026-10-01T00:00:00Z'), userId: 'u1', user: { displayName: '李四', role: 'leader' } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    const ev = r.events.find(e => e.type === 'SUPPLIER_RESTORED')!;
    expect(ev.detail).toBe('从「已停用」恢复（整改完成）');
    expect(ev.actor).toEqual({ name: '李四', role: 'leader' });
  });
});
