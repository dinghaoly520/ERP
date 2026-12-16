import { SupplierService } from './supplier.service';
import { SUPPLIER_CHANGE_FIELD_LABELS } from './supplier-change-fields';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { VerificationService } from '../verification/verification.service';
import { LlmService } from '../local-ai/llm.service';
import { CompanyScopeService } from '../company/company-scope';
import { sealField } from '../common/crypto/field-crypto';

/**
 * 供应商全行为时间轴（2026-12-10，spec docs/superpowers/specs/2026-12-10-supplier-timeline-actor-design.md）：
 * 审批类事件必须带审批人（actor 结构化栏，用户裁定「不能只记录节点和时间」）；
 * 撤回注册不再被白名单跳过；评价人迁 actor 栏；水叮当访问留痕等非生命周期审计仍被过滤。
 * 邀请意向域与投标域（回执轨迹/意向/未投递/获取文件/投递/报价轮/澄清/异议/评标结果/通知书）事件在后半。
 */
describe('SupplierService.getSupplierTimeline——审批人与行为补全', () => {
  let service: SupplierService;
  let prisma: any;
  let scope: any; // CompanyScopeService mock——resolveScope 决定链审批事件按查看人公司收窄的视野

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
    scope = module.get(CompanyScopeService);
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

  it('变更/转正提交事件生成（此前提交动作完全缺位）', async () => {
    await make();
    (prisma.supplierChangeRecord.findMany as jest.Mock).mockResolvedValue([
      { fieldName: 'companyEmail', fieldLabel: '公司邮箱', reason: '邮箱变更', createdAt: new Date('2026-11-20T08:00:00Z') },
      { fieldName: 'convertToRegular', fieldLabel: '临时转正', reason: null, createdAt: new Date('2026-11-22T08:00:00Z') },
    ]);
    const r = await service.getSupplierTimeline('s1');
    const cs = r.events.filter(e => e.type === 'change_submitted');
    expect(cs).toHaveLength(2);
    expect(cs[0].label).toBe('提交变更申请');
    expect(cs[0].detail).toBe('公司邮箱（原因：邮箱变更）');
    expect(cs[0].actor).toBeUndefined();
    expect(cs[1].label).toBe('提交转正申请');
    expect(cs[1].detail).toBe('临时转正');
    expect(cs[1].actor).toBeUndefined(); // 转正同属供应商自提交——不设 actor
  });

  it('变更提交的字段名经词表归一：存量裸英文 fieldLabel 不外泄', async () => {
    await make();
    (prisma.supplierChangeRecord.findMany as jest.Mock).mockResolvedValue([
      // 异构客户端曾把字段键直接当 fieldLabel 落库（2026-10-29 实录）——按词表出中文名
      { fieldName: 'legalPerson', fieldLabel: 'legalPerson', reason: null, createdAt: new Date('2026-11-21T08:00:00Z') },
      // 词表外字段且无可用中文名——通用兜底，不回落裸 fieldName
      { fieldName: 'legacyField', fieldLabel: '', reason: null, createdAt: new Date('2026-11-21T09:00:00Z') },
    ]);
    const r = await service.getSupplierTimeline('s1');
    const details = r.events.filter(e => e.type === 'change_submitted').map(e => e.detail);
    // 词表里每个字段的中文名由 supplier-change-fields.spec 逐字守，这里只钉「取的是词表输出」
    expect(details).toEqual([SUPPLIER_CHANGE_FIELD_LABELS.legalPerson, '资料信息']);
    expect(details[0]).not.toBe('legalPerson');
  });

  it('归属公司链审批事件：公司名 join + 审批人', async () => {
    await make();
    (prisma.supplierCompanyLink.findMany as jest.Mock).mockResolvedValue([
      { id: 'l1', companyId: 'c1' },
    ]);
    (prisma.auditLog.findMany as jest.Mock)
      .mockResolvedValueOnce([]) // #2 supplier 资源审计
      .mockResolvedValueOnce([   // 链审计（第二次调用）
        { action: 'SUPPLIER_LINK_PASSED_STAFF', details: { supplierId: 's1', companyId: 'c1', reason: '同意引入' }, createdAt: new Date('2026-11-25T03:00:00Z'), user: { displayName: '李四', role: 'staff' } },
        { action: 'SUPPLIER_LINK_LEAVE_APPROVED', details: { supplierId: 's1', companyId: 'c1' }, createdAt: new Date('2026-11-26T03:00:00Z'), user: { displayName: '管理员甲', role: 'admin' } },
      ]);
    (prisma.company.findMany as jest.Mock).mockResolvedValue([{ id: 'c1', name: ' 四川水发建设有限公司 ' }]);
    const r = await service.getSupplierTimeline('s1');
    const join = r.events.find(e => e.type === 'SUPPLIER_LINK_PASSED_STAFF')!;
    expect(join.label).toBe('加入公司初审通过');
    expect(join.detail).toBe('公司：四川水发建设有限公司（同意引入）');
    expect(join.actor).toEqual({ name: '李四', role: 'staff' });
    expect(r.events.find(e => e.type === 'SUPPLIER_LINK_LEAVE_APPROVED')!.label).toBe('退出公司审核通过');
  });

  it('链审计按 resourceType=supplier_company_link + linkId 查询（不是 supplierId）；无归属公司链时不发这两次查询', async () => {
    await make();
    (prisma.supplierCompanyLink.findMany as jest.Mock).mockResolvedValue([{ id: 'l1', companyId: 'c1' }]);
    // 链审计的 details.companyId 也并入公司名查找集合——公司名解析不只靠 link 行
    (prisma.auditLog.findMany as jest.Mock)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { action: 'SUPPLIER_LINK_REJECTED', details: { supplierId: 's1', companyId: 'c2', stage: 'STAFF', reason: '材料不全' }, createdAt: new Date('2026-11-25T03:00:00Z'), user: { displayName: '李四', role: 'staff' } },
        // 白名单外的 action 不出事件（与 #2 审计环同一道闸）
        { action: 'SUPPLIER_LINK_MYSTERY', details: { supplierId: 's1', companyId: 'c2' }, createdAt: new Date('2026-11-25T04:00:00Z'), user: { displayName: '李四', role: 'staff' } },
      ]);
    (prisma.company.findMany as jest.Mock).mockResolvedValue([{ id: 'c1', name: '甲公司' }, { id: 'c2', name: '乙公司' }]);
    const r = await service.getSupplierTimeline('s1');
    expect(r.events.find(e => e.type === 'SUPPLIER_LINK_REJECTED')!.detail).toBe('公司：乙公司（材料不全）');
    expect(r.events.some(e => e.type === 'SUPPLIER_LINK_MYSTERY')).toBe(false);
    expect(prisma.auditLog.findMany).toHaveBeenCalledTimes(2);
    expect((prisma.auditLog.findMany as jest.Mock).mock.calls[1][0]).toEqual({
      where: { resourceType: 'supplier_company_link', resourceId: { in: ['l1'] } },
      orderBy: { createdAt: 'asc' },
      select: { action: true, details: true, createdAt: true, user: { select: { displayName: true, role: true } } },
    });
    expect(prisma.company.findMany).toHaveBeenCalledWith({ where: { id: { in: ['c1', 'c2'] } }, select: { id: true, name: true } });

    // 无归属公司链：不发链审计与公司名两次查询
    await make();
    await service.getSupplierTimeline('s1');
    expect(prisma.auditLog.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.company.findMany).not.toHaveBeenCalled();
  });

  it('链审批事件按查看人公司收窄：非全视野只见本公司相关的链，全视野（admin）两条都在', async () => {
    await make();
    (prisma.supplierCompanyLink.findMany as jest.Mock).mockResolvedValue([
      { id: 'l1', companyId: 'c1' },
      { id: 'l2', companyId: 'c2' },
    ]);
    const linkAudits = [
      { resourceId: 'l1', action: 'SUPPLIER_LINK_APPROVED', details: { supplierId: 's1', companyId: 'c1', stage: 'ADMIN' }, createdAt: new Date('2026-11-25T03:00:00Z'), user: { displayName: '管理员甲', role: 'admin' } },
      { resourceId: 'l2', action: 'SUPPLIER_LINK_LEAVE_REJECTED', details: { supplierId: 's1', companyId: 'c2', stage: 'STAFF', reason: '乙公司内部意见' }, createdAt: new Date('2026-11-26T03:00:00Z'), user: { displayName: '乙审批人', role: 'staff' } },
    ];
    // 按查询条件回数据（仿真库）：链审计只回 resourceId 命中的行
    (prisma.auditLog.findMany as jest.Mock).mockImplementation((args: any) =>
      args.where.resourceType === 'supplier_company_link'
        ? linkAudits.filter(a => args.where.resourceId.in.includes(a.resourceId))
        : []);
    (prisma.company.findMany as jest.Mock).mockResolvedValue([{ id: 'c1', name: '甲公司' }, { id: 'c2', name: '乙公司' }]);
    const linkTypes = (events: Array<{ type: string }>) => events.filter(e => e.type.startsWith('SUPPLIER_LINK_')).map(e => e.type);

    // 非全视野（本公司=c1）：只出 c1 的链事件——乙公司的公司名、审批人、缘由整条不出现
    (scope.resolveScope as jest.Mock).mockResolvedValue({ all: false, companyIds: ['c1'] });
    const staff = { sub: 'u1', role: 'staff', username: 'x' } as any;
    const r = await service.getSupplierTimeline('s1', staff);
    expect(scope.resolveScope).toHaveBeenCalledWith(staff);
    expect(linkTypes(r.events)).toEqual(['SUPPLIER_LINK_APPROVED']);
    expect(JSON.stringify(r.events)).not.toContain('乙');
    // 链审计与公司名都只按视野内的链查
    expect((prisma.auditLog.findMany as jest.Mock).mock.calls[1][0].where).toEqual({ resourceType: 'supplier_company_link', resourceId: { in: ['l1'] } });
    expect(prisma.company.findMany).toHaveBeenLastCalledWith({ where: { id: { in: ['c1'] } }, select: { id: true, name: true } });

    // 全视野（admin）：两条都在
    (scope.resolveScope as jest.Mock).mockResolvedValue({ all: true });
    const r2 = await service.getSupplierTimeline('s1', { sub: 'adm', role: 'admin', username: 'a' } as any);
    expect(linkTypes(r2.events)).toEqual(['SUPPLIER_LINK_APPROVED', 'SUPPLIER_LINK_LEAVE_REJECTED']);
    expect((prisma.auditLog.findMany as jest.Mock).mock.calls[3][0].where).toEqual({ resourceType: 'supplier_company_link', resourceId: { in: ['l1', 'l2'] } });

    // 视野内一条链都没有（如主归属在本公司、链全在他司）：零链事件，两次查询都不发
    (scope.resolveScope as jest.Mock).mockResolvedValue({ all: false, companyIds: ['c3'] });
    const r3 = await service.getSupplierTimeline('s1', { sub: 'u3', role: 'staff', username: 'c' } as any);
    expect(linkTypes(r3.events)).toEqual([]);
    // auditLog.findMany：三轮各一次 supplier 资源审计 + 前两轮各一次链审计 = 5，第三轮没发链审计
    expect((prisma.auditLog.findMany as jest.Mock).mock.calls.length).toBe(5);
    expect(prisma.company.findMany).toHaveBeenCalledTimes(2); // 前两轮各一次，第三轮不再查
  });

  it('邀请回执轨迹四态事件化（通知/自答/代回应带经办/超时弃权）', async () => {
    await make();
    (prisma.invitationRsvpLog.findMany as jest.Mock).mockResolvedValue([
      { action: 'NOTIFIED', actorType: 'SYSTEM', createdAt: new Date('2026-10-01T01:00:00Z'), rsvp: { title: 'XX项目采购邀请' } },
      { action: 'RESPONDED', actorType: 'SUPPLIER', toStatus: 'ACCEPTED', note: '可参加', createdAt: new Date('2026-10-02T01:00:00Z'), rsvp: { title: 'XX项目采购邀请' } },
      { action: 'STAFF_MARKED', actorType: 'STAFF', actorName: '李四', fromStatus: 'ACCEPTED', toStatus: 'DECLINED', reason: '电话确认档期冲突', createdAt: new Date('2026-10-03T01:00:00Z'), rsvp: { title: 'XX项目采购邀请' } },
      { action: 'AUTO_DECLINED', actorType: 'SYSTEM', createdAt: new Date('2026-10-04T01:00:00Z'), rsvp: { title: 'YY项目采购邀请' } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    expect(r.events.find(e => e.type === 'rsvp_notified')!.detail).toBe('XX项目采购邀请');
    const resp = r.events.find(e => e.type === 'rsvp_responded')!;
    expect(resp.label).toBe('回执：确认参加');
    expect(resp.detail).toContain('（备注：可参加）');
    expect(resp.actor).toBeUndefined();
    const marked = r.events.find(e => e.type === 'rsvp_staff_marked')!;
    expect(marked.detail).toContain('确认参加 → 拒绝参加');
    expect(marked.actor).toEqual({ name: '李四' });
    expect(r.events.find(e => e.type === 'rsvp_auto_declined')!.label).toBe('超时未回执');
  });

  it('确认参与与确认未投递事故', async () => {
    await make();
    (prisma.supplierBidIntent.findMany as jest.Mock).mockResolvedValue([
      { confirmedAt: new Date('2026-10-05T01:00:00Z'), project: { name: 'XX项目', projectCode: 'SWHI-TP-1' } },
    ]);
    (prisma.supplierBidNoShow.findMany as jest.Mock).mockResolvedValue([
      { track: 'RSVP', legacy: false, detectedAt: new Date('2026-10-20T01:00:00Z'), project: { name: 'XX项目', projectCode: 'SWHI-TP-1' } },
      { track: 'INTENT', legacy: false, detectedAt: new Date('2026-10-20T02:00:00Z'), project: { name: 'YY项目', projectCode: 'SWHI-TP-2' } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    expect(r.events.find(e => e.type === 'bid_intent')!.label).toBe('确认参与');
    // 两条承诺路径的叫法：回执确认 / 拟参与（基线 3.4，不再写「公开意向」）
    expect(r.events.filter(e => e.type === 'bid_noshow').map(e => e.detail)).toEqual([
      'XX项目（SWHI-TP-1）· 回执确认',
      'YY项目（SWHI-TP-2）· 拟参与',
    ]);
  });

  it('投标域：获取文件/投递（万元单位直出）/报价轮（元）', async () => {
    await make();
    // 夹具按真实行形状给（防「夹具通过、线上恒空」）：新轨承诺价在 decryptedPrice、bidPrice 列恒 null；
    // 报价只在名册行解密成功后出（拆封闸见下一条用例）
    (prisma.bidSupplier.findMany as jest.Mock).mockResolvedValue([
      { id: 'bs1', projectId: 'p1', decryptStatus: 'SUCCESS', submitStatus: '已提交', lastDownloadAt: new Date('2026-10-10T01:00:00Z'), createdAt: new Date('2026-10-08T01:00:00Z'), project: { name: 'XX项目', projectCode: 'SWHI-TP-1' } },
    ]);
    (prisma.supplierBidSubmission.findMany as jest.Mock).mockResolvedValue([
      { bidPrice: null, decryptedPrice: '153.95', envelopeVersion: 'dual-v3', projectId: 'p1', serverSubmittedAt: new Date('2026-10-15T01:00:00Z'), submittedAt: null, project: { name: 'XX项目', projectCode: 'SWHI-TP-1' } },
    ]);
    (prisma.bidQuote.findMany as jest.Mock).mockResolvedValue([
      // 报价提交即密封（status=sealed），主持端「公布报价」才置 opened——已开标的报价带金额（元侧直显）
      { quotePrice: { toString: () => '980000' }, status: 'opened', submittedAt: new Date('2026-10-16T01:00:00Z'), round: { roundNo: 2, project: { name: 'XX项目', projectCode: 'SWHI-TP-1' } } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    expect(r.events.find(e => e.type === 'doc_download')!.label).toBe('获取采购文件');
    const sub = r.events.find(e => e.type === 'bid_submitted')!;
    expect(sub.label).toBe('投递');
    expect(sub.detail).toContain('报价 153.95 万元');
    expect(r.events.find(e => e.type === 'bid_quote')!.label).toBe('第 2 轮报价');
    expect(r.events.find(e => e.type === 'bid_quote')!.detail).toBe('XX项目（SWHI-TP-1） · 报价 ¥980000');
    // 查询契约：报价轮按名册行 id 集查；投递只取已投递（撤回的投递不出事件）
    expect(prisma.bidQuote.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { bidSupplierId: { in: ['bs1'] } } }));
    expect(prisma.supplierBidSubmission.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { supplierId: 's1', status: 'submitted' } }));
  });

  it('参与项目事件的投递状态经共享包 BID_SUBMIT_STATUS_LABEL 出字（已提交→已投递、已撤回→已撤回、待提交不带后缀）', async () => {
    await make();
    const row = (id: string, code: string, name: string, submitStatus: string) => ({
      id, projectId: `p-${id}`, decryptStatus: 'PENDING', submitStatus, lastDownloadAt: null,
      createdAt: new Date('2026-10-08T01:00:00Z'), project: { name, projectCode: code },
    });
    (prisma.bidSupplier.findMany as jest.Mock).mockResolvedValue([
      row('bs1', 'A-1', '甲项目', '已提交'),
      row('bs2', 'B-2', '乙项目', '已撤回'),
      row('bs3', 'C-3', '丙项目', '待提交'),
    ]);
    const r = await service.getSupplierTimeline('s1');
    // 同一时刻的三条按插入序；标签只管出字，没有第三种说法（「已投标」）
    expect(r.events.filter(e => e.type === 'bid').map(e => e.detail)).toEqual([
      '甲项目（A-1） · 已投递',
      '乙项目（B-2） · 已撤回',
      '丙项目（C-3）',
    ]);
  });

  it('投递报价拆封闸：未解密不出报价；解密成功后新轨读 decryptedPrice（万元）、旧轨密封价解封后原文直出', async () => {
    await make();
    // 旧轨 bidPrice 入库即密封（v1: 前缀）——用真实密封函数造夹具，钉「读端解封」这一步
    const kms = 'timeline-spec-kms-secret';
    const prevKms = process.env.KMS_SECRET;
    process.env.KMS_SECRET = kms;
    try {
      (prisma.bidSupplier.findMany as jest.Mock).mockResolvedValue([
        { id: 'bs-sealed', projectId: 'p-sealed', decryptStatus: 'PENDING', submitStatus: '已提交', createdAt: new Date('2026-10-18T01:00:00Z'), project: { name: '未解密项目', projectCode: 'SWHI-TP-9' } },
        { id: 'bs-legacy', projectId: 'p-legacy', decryptStatus: 'SUCCESS', submitStatus: '已提交', createdAt: new Date('2026-06-18T01:00:00Z'), project: { name: '旧轨项目', projectCode: 'SWHI-TP-8' } },
      ]);
      (prisma.supplierBidSubmission.findMany as jest.Mock).mockResolvedValue([
        // 真实行未解密时 decryptedPrice 恒 null——这里故意给值：闸看的是名册行的解密状态，不是「有没有值」
        { bidPrice: null, decryptedPrice: '153.95', envelopeVersion: 'dual-v3', projectId: 'p-sealed', serverSubmittedAt: new Date('2026-10-18T02:00:00Z'), submittedAt: null, project: { name: '未解密项目', projectCode: 'SWHI-TP-9' } },
        { bidPrice: sealField('1150万元', kms), decryptedPrice: null, envelopeVersion: null, projectId: 'p-legacy', serverSubmittedAt: new Date('2026-06-18T02:00:00Z'), submittedAt: null, project: { name: '旧轨项目', projectCode: 'SWHI-TP-8' } },
        // 服务端提交时间缺失（存量）→ 回退客户端提交时间
        { bidPrice: null, decryptedPrice: null, envelopeVersion: 'dual-v3', projectId: 'p-fallback', serverSubmittedAt: null, submittedAt: new Date('2026-07-18T02:00:00Z'), project: { name: '回退项目', projectCode: 'SWHI-TP-7' } },
        // 两个时间戳都没有：不造事件（无可靠时间锚点）
        { bidPrice: null, decryptedPrice: null, envelopeVersion: 'dual-v3', projectId: 'p-none', serverSubmittedAt: null, submittedAt: null, project: { name: '无时间戳', projectCode: 'SWHI-TP-6' } },
      ]);
      const r = await service.getSupplierTimeline('s1');
      const subs = r.events.filter(e => e.type === 'bid_submitted');
      expect(subs).toHaveLength(3);
      expect(subs.find(e => e.detail.includes('SWHI-TP-9'))!.detail).toBe('未解密项目（SWHI-TP-9）');
      expect(subs.find(e => e.detail.includes('SWHI-TP-8'))!.detail).toBe('旧轨项目（SWHI-TP-8） · 报价 1150万元');
      expect(subs.find(e => e.detail.includes('SWHI-TP-7'))!.at).toBe('2026-07-18T02:00:00.000Z');
      // 密文本身不外泄：读的是解封后的明文，不是落库的密封串
      expect(JSON.stringify(r.events)).not.toContain('v1:');
    } finally {
      if (prevKms === undefined) delete process.env.KMS_SECRET;
      else process.env.KMS_SECRET = prevKms;
    }
  });

  it('评标结果三态：中标（带金额）/名次/废标（带原因）', async () => {
    await make();
    (prisma.bidEvaluationResult.findMany as jest.Mock).mockResolvedValue([
      { winner: true, rank: 1, disqualified: false, bidPrice: { toString: () => '1539500' }, totalScore: { toString: () => '92.5' }, generatedAt: new Date('2026-11-01T01:00:00Z'), project: { name: 'XX项目', projectCode: 'SWHI-TP-1' } },
      { winner: false, rank: 2, disqualified: false, bidPrice: null, totalScore: { toString: () => '88' }, generatedAt: new Date('2026-11-02T01:00:00Z'), project: { name: 'YY项目', projectCode: 'SWHI-TP-2' } },
      { winner: false, rank: 3, disqualified: true, disqualifiedReason: '资质不符', bidPrice: null, totalScore: { toString: () => '0' }, generatedAt: new Date('2026-11-03T01:00:00Z'), project: { name: 'ZZ项目', projectCode: 'SWHI-TP-3' } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    const win = r.events.find(e => e.type === 'bid_result_win')!;
    expect(win.label).toBe('中标');
    expect(win.detail).toContain('¥1539500');
    expect(r.events.find(e => e.type === 'bid_result_rank')!.label).toBe('评标结果：第 2 名');
    const inv = r.events.find(e => e.type === 'bid_result_invalid')!;
    expect(inv.detail).toContain('（资质不符）');
  });

  it('澄清两态/异议两态/通知书送达与签收', async () => {
    await make();
    (prisma.bidClarification.findMany as jest.Mock).mockResolvedValue([
      { question: '请说明质保期', status: '已回复', reply: '质保期两年', replyChannel: 'online', createdAt: new Date('2026-11-05T01:00:00Z'), updatedAt: new Date('2026-11-06T01:00:00Z'), project: { name: 'XX项目', projectCode: 'SWHI-TP-1' } },
      // 长问句进 detail 截断（40 字加省略号）；待回复且无答复——只出「收到」，不出「答复」
      { question: '一'.repeat(45), status: '待回复', reply: null, replyChannel: null, createdAt: new Date('2026-11-07T01:00:00Z'), updatedAt: new Date('2026-11-07T01:00:00Z'), project: { name: 'YY项目', projectCode: 'SWHI-TP-2' } },
    ]);
    (prisma.supplierObjection.findMany as jest.Mock).mockResolvedValue([
      { title: '对评标结果的异议', projectCode: 'SWHI-TP-1', createdAt: new Date('2026-11-10T01:00:00Z'), answeredAt: new Date('2026-11-12T01:00:00Z'), answeredByName: '李四' },
    ]);
    (prisma.awardLetterDelivery.findMany as jest.Mock).mockResolvedValue([
      { deliveredAt: new Date('2026-11-20T01:00:00Z'), signedAt: new Date('2026-11-21T01:00:00Z'), project: { name: 'XX项目', projectCode: 'SWHI-TP-1' } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    expect(r.events.find(e => e.type === 'clarification_received')!.label).toBe('收到澄清要求');
    expect(r.events.find(e => e.type === 'clarification_replied')!.detail).toContain('质保期两年');
    expect(r.events.filter(e => e.type === 'clarification_replied')).toHaveLength(1);
    expect(r.events.find(e => e.type === 'clarification_received' && e.detail.includes('SWHI-TP-2'))!.detail).toBe(`YY项目（SWHI-TP-2）：${'一'.repeat(40)}…`);
    expect(r.events.find(e => e.type === 'objection_answered')!.actor).toEqual({ name: '李四' });
    expect(r.events.find(e => e.type === 'award_letter_signed')!.label).toBe('签收中标通知书');
  });

  it('行为域边界分支：补录代回应不出变更箭头/拟参与存量未投递/拒绝回执/中标无金额/未公布报价不出金额/未答复异议/通知书只送达未签收', async () => {
    await make();
    (prisma.invitationRsvpLog.findMany as jest.Mock).mockResolvedValue([
      // 电话核实补录路径：无 fromStatus——只出缘由，不拼「待回执 → …」箭头
      { action: 'STAFF_MARKED', actorType: 'STAFF', actorName: '王五', toStatus: 'ACCEPTED', reason: '电话核实可参加', createdAt: new Date('2026-10-06T01:00:00Z'), rsvp: { title: 'ZZ项目采购邀请' } },
      { action: 'RESPONDED', actorType: 'SUPPLIER', fromStatus: 'PENDING', toStatus: 'DECLINED', note: null, createdAt: new Date('2026-10-07T01:00:00Z'), rsvp: { title: 'ZZ项目采购邀请' } },
    ]);
    (prisma.supplierBidNoShow.findMany as jest.Mock).mockResolvedValue([
      { track: 'INTENT', legacy: true, detectedAt: new Date('2026-10-21T01:00:00Z'), project: { name: 'YY项目', projectCode: 'SWHI-TP-2' } },
    ]);
    (prisma.bidEvaluationResult.findMany as jest.Mock).mockResolvedValue([
      { winner: true, rank: 1, disqualified: false, bidPrice: null, totalScore: { toString: () => '90' }, generatedAt: new Date('2026-11-01T01:00:00Z'), project: { name: 'XX项目', projectCode: 'SWHI-TP-1' } },
    ]);
    (prisma.bidQuote.findMany as jest.Mock).mockResolvedValue([
      // 报价未公布（仍密封）：只记「第几轮报价」这件事，不出金额
      { quotePrice: { toString: () => '500000' }, status: 'sealed', submittedAt: new Date('2026-11-08T01:00:00Z'), round: { roundNo: 1, project: { name: 'XX项目', projectCode: 'SWHI-TP-1' } } },
    ]);
    (prisma.supplierObjection.findMany as jest.Mock).mockResolvedValue([
      { title: '对采购文件的异议', projectCode: null, createdAt: new Date('2026-11-09T01:00:00Z'), answeredAt: null, answeredByName: null },
    ]);
    (prisma.awardLetterDelivery.findMany as jest.Mock).mockResolvedValue([
      { deliveredAt: new Date('2026-11-20T01:00:00Z'), signedAt: null, project: { name: 'XX项目', projectCode: 'SWHI-TP-1' } },
    ]);
    const r = await service.getSupplierTimeline('s1');
    const byType = (t: string) => r.events.filter(e => e.type === t);
    expect(byType('rsvp_staff_marked')).toHaveLength(1);
    expect(byType('rsvp_staff_marked')[0].detail).toBe('ZZ项目采购邀请（电话核实可参加）');
    expect(byType('rsvp_staff_marked')[0].actor).toEqual({ name: '王五' });
    expect(byType('rsvp_responded')[0].label).toBe('回执：拒绝参加');
    expect(byType('rsvp_notified')).toHaveLength(0);
    expect(byType('bid_noshow')[0].detail).toBe('YY项目（SWHI-TP-2）· 拟参与 · 存量标记');
    expect(byType('bid_result_win')[0].detail).toBe('XX项目（SWHI-TP-1）');
    expect(byType('bid_quote')[0].detail).toBe('XX项目（SWHI-TP-1）');
    expect(byType('objection_filed')[0].detail).toBe('对采购文件的异议');
    expect(byType('objection_answered')).toHaveLength(0);
    expect(byType('award_letter_delivered')[0].label).toBe('中标通知书送达');
    expect(byType('award_letter_signed')).toHaveLength(0);
  });
});
