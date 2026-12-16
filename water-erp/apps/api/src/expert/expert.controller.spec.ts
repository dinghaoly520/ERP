import { Test, TestingModule } from '@nestjs/testing';
import { ExpertController } from './expert.controller';
import { ExpertService } from './expert.service';
import { ExpertMemoService } from './expert-memo.service';
import { ExpertAdminService } from './expert-admin.service';
import { PrismaService } from '../prisma/prisma.service';
import { BidGateway } from '../bid/bid.gateway';
import { TenderClarificationService } from '../tender-clarification/tender-clarification.service';

describe('ExpertController', () => {
  let controller: ExpertController;
  let expertService: any;
  let expertAdminService: any;
  let prisma: any;

  beforeEach(async () => {
    expertService = {
      getTenderDocument: jest.fn(),
      downloadTenderDocument: jest.fn(),
      confirmAiConsent: jest.fn(),
    };
    // 2026-10-21 连拒预警：rsvp 两路径拒绝入账后计算连拒段
    expertAdminService = { autoPromoteCandidate: jest.fn().mockResolvedValue(null), maybeAutoPromote: jest.fn().mockResolvedValue(null), maybeAlertExpertDeclineStreak: jest.fn().mockResolvedValue(0) };
    prisma = {
      // 2026-10-21 留痕适配：rsvp 两路径改守卫式 updateMany（原子锁/防双写轨迹）+ expertInvitationLog
      bidExpert: { findUnique: jest.fn(), update: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      expertInvitationLog: { create: jest.fn().mockResolvedValue({}) },
      // I2（2026-09-24 全链审计）：rsvpRespond 婉拒前读项目阶段（终态拒绝写 declined）
      bidProject: { findUnique: jest.fn().mockResolvedValue({ stage: 'SUBMIT' }) },
    };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [ExpertController],
      providers: [
        { provide: ExpertService, useValue: expertService },
        // ExpertController 构造器第 2 参（N7 用例给 autoPromoteCandidate mock）
        { provide: ExpertAdminService, useValue: expertAdminService },
        // 构造器第 4 参（A-136 澄清文件端点，本 spec 不触达，空 mock 即可）
        { provide: TenderClarificationService, useValue: {} },
        // 构造器第 5/6 参（本 spec 不触达，空 mock 即可；N6 RSVP 用例另给 bidExpert mock）
        { provide: PrismaService, useValue: prisma },
        { provide: BidGateway, useValue: {} },
        {
          provide: ExpertMemoService,
          useValue: {
            getMemos: jest.fn(),
            createMemo: jest.fn(),
            updateMemo: jest.fn(),
            deleteMemo: jest.fn(),
            getInkUrl: jest.fn(),
          },
        },
      ],
    }).compile();
    controller = module.get<ExpertController>(ExpertController);
  });

  describe('getTenderDocument', () => {
    it('透传给 service', async () => {
      expertService.getTenderDocument.mockResolvedValue(null);
      await controller.getTenderDocument('user-1', 'proj-1');
      expect(expertService.getTenderDocument).toHaveBeenCalledWith('user-1', 'proj-1');
    });
  });

  describe('downloadTenderDocument', () => {
    it('设 inline Content-Disposition + Content-Type 并发送 PDF buffer', async () => {
      const buffer = Buffer.from('%PDF-1.4 fake');
      expertService.downloadTenderDocument.mockResolvedValue({
        buffer, fileName: '招标文件.pdf', mimeType: 'application/pdf',
      });
      const res = { setHeader: jest.fn(), send: jest.fn() } as any;

      await controller.downloadTenderDocument('user-1', 'proj-1', res);

      expect(expertService.downloadTenderDocument).toHaveBeenCalledWith('user-1', 'proj-1');
      expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf');
      expect(res.setHeader).toHaveBeenCalledWith(
        'Content-Disposition',
        expect.stringContaining('inline'),
      );
      expect(res.send).toHaveBeenCalledWith(buffer);
    });
  });

  describe('confirmAiConsent', () => {
    it('透传给 service', async () => {
      expertService.confirmAiConsent.mockResolvedValue({ aiConsentConfirmed: true });
      await controller.confirmAiConsent('user-1', 'proj-1');
      expect(expertService.confirmAiConsent).toHaveBeenCalledWith('user-1', 'proj-1');
    });
  });

  describe('rsvpRespond — N6 RSVP 过期文案与实际 TTL 一致', () => {
    afterEach(() => {
      delete process.env.EXPERT_RSVP_TTL_HOURS;
    });

    it('N6：RSVP_EXPIRED 文案用环境变量时长（默认 15 分钟）', async () => {
      delete process.env.EXPERT_RSVP_TTL_HOURS;
      prisma.bidExpert.findUnique.mockResolvedValue({
        id: 'be-1', projectId: 'p1', rsvpToken: 't',
        rsvpExpiresAt: new Date(Date.now() - 1000), invitationStatus: 'pending',
      });
      await expect(controller.rsvpRespond('t', { status: 'confirmed' })).rejects.toMatchObject({
        response: { error: expect.stringContaining('15分钟') },
      });
    });

    it('N6：EXPERT_RSVP_TTL_HOURS=6 时文案同步为 6小时（不再写死 15分钟）', async () => {
      process.env.EXPERT_RSVP_TTL_HOURS = '6';
      prisma.bidExpert.findUnique.mockResolvedValue({
        id: 'be-1', projectId: 'p1', rsvpToken: 't',
        rsvpExpiresAt: new Date(Date.now() - 1000), invitationStatus: 'pending',
      });
      await expect(controller.rsvpRespond('t', { status: 'confirmed' })).rejects.toMatchObject({
        response: { error: expect.stringContaining('6小时') },
      });
    });
  });

  describe('N7 补全：递补仅正选空缺触发 + verify 弃权路径递补（D7）', () => {
    const future = new Date(Date.now() + 60_000);
    const past = new Date(Date.now() - 60_000);
    const project = {
      name: '测试项目', projectCode: 'PC-1', procurementMethod: '公开招标', openTime: null,
      projectManagementItemId: null, scope: '', qualification: '', riskNote: '',
      stage: 'SUBMIT', // I2：rsvpVerify 过期分支读 be.project.stage 做终态判定
    };

    it('rsvpRespond：正选婉拒 → 不自动递补（F6 2026-12-03 用户裁定：空缺留给补选/手动替换）', async () => {
      prisma.bidExpert.findUnique.mockResolvedValue({
        id: 'be-1', projectId: 'p1', rsvpExpiresAt: future,
        invitationStatus: 'pending', expertRole: '正选',
      });
      const res = await controller.rsvpRespond('t', { status: 'declined' });
      expect(expertAdminService.maybeAutoPromote).not.toHaveBeenCalled();
      expect(res).not.toHaveProperty('promoted');
      expect(res.success).toBe(true);
    });

    it('rsvpRespond：候补婉拒 → 不递补（候补婉拒不产生正选空缺）', async () => {
      prisma.bidExpert.findUnique.mockResolvedValue({
        id: 'be-2', projectId: 'p1', rsvpExpiresAt: future,
        invitationStatus: 'pending', expertRole: '候补',
      });
      const res = await controller.rsvpRespond('t', { status: 'declined' });
      expect(expertAdminService.maybeAutoPromote).not.toHaveBeenCalled();
      expect(res).not.toHaveProperty('promoted');
    });

    it('rsvpVerify：过期+pending+正选 → 自动弃权、不递补（F6：盲转正虚占席位，空缺留给补选/手动替换）', async () => {
      prisma.bidExpert.findUnique.mockResolvedValue({
        id: 'be-1', projectId: 'p1', rsvpExpiresAt: past, invitationStatus: 'pending',
        expertRole: '正选', expertName: '甲', major: '水利', isLead: false, rsvpRespondedAt: null,
        project,
      });
      await controller.rsvpVerify('t');
      expect(prisma.bidExpert.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 'be-1', invitationStatus: 'pending' },
        data: expect.objectContaining({ invitationStatus: 'declined', invitationActorType: 'SYSTEM' }),
      }));
      expect(expertAdminService.maybeAutoPromote).not.toHaveBeenCalled();
    });

    it('rsvpVerify：过期+pending+候补 → 自动弃权但不递补', async () => {
      prisma.bidExpert.findUnique.mockResolvedValue({
        id: 'be-2', projectId: 'p1', rsvpExpiresAt: past, invitationStatus: 'pending',
        expertRole: '候补', expertName: '乙', major: '地质', isLead: false, rsvpRespondedAt: null,
        project,
      });
      await controller.rsvpVerify('t');
      expect(prisma.bidExpert.updateMany).toHaveBeenCalled();
      expect(expertAdminService.maybeAutoPromote).not.toHaveBeenCalled();
    });
  });

  describe('I7-1 — rsvpVerify 回包按回执页消费面收窄（2026-12-11 用户裁定）', () => {
    it('只回页面在用字段；不再吐 projectName/projectCode/major/isLead/projectScope', async () => {
      prisma.companyPlace = { findFirst: jest.fn().mockResolvedValue({ address: '成都市高新区天府大道1号' }) };
      // 绊线载体：收窄后 verify 不再查 PMI 编号（mock 必须存在，断言「没被调」才有效）
      prisma.projectManagementItem = { findUnique: jest.fn() };
      prisma.bidExpert.findUnique.mockResolvedValue({
        id: 'be-1', projectId: 'p1', rsvpToken: 't',
        rsvpExpiresAt: new Date(Date.now() + 60_000), invitationStatus: 'pending',
        expertRole: '正选', expertName: '甲', major: '水利', isLead: true, rsvpRespondedAt: null,
        invitationActorType: null, expertRespondedAt: null, expertStatus: null,
        project: {
          name: '测试项目', projectCode: 'PC-1', procurementMethod: '公开招标',
          openTime: new Date('2026-12-20T09:00:00Z'), projectManagementItemId: 'pmi-1',
          scope: '详见附件', qualification: '水利一级', riskNote: '无', stage: 'SUBMIT',
          companyId: 'co-1', company: { name: '四川水发建设有限公司' },
        },
      });

      const res = await controller.rsvpVerify('t');

      // 页面在用：致谢名/候补判据/信息卡四项/状态/过期时刻/回执号/作答方口径
      expect(res).toMatchObject({
        expertName: '甲', expertRole: '正选',
        companyName: '四川水发建设有限公司', openLocation: '成都市高新区天府大道1号',
        procurementMethod: '公开招标', status: 'pending', expired: false,
        rsvpNo: expect.any(String), invitationActorType: null,
      });
      // 收窄掉的过取字段（2026-10-27 四项裁定当时只改了页面，接口照吐）
      for (const key of ['projectName', 'projectCode', 'major', 'isLead', 'projectScope']) {
        expect(res).not.toHaveProperty(key);
      }
      // 连带：不再为编号/概况查 PMI
      expect(prisma.projectManagementItem.findUnique).not.toHaveBeenCalled();
    });

    it('过期链接只回状态位（I7-1 后半，2026-12-11 评审补齐）——不吐专家姓名与项目四项', async () => {
      prisma.companyPlace = { findFirst: jest.fn().mockResolvedValue({ address: '成都市高新区天府大道1号' }) };
      prisma.bidExpert.findUnique.mockResolvedValue({
        id: 'be-9', projectId: 'p1', rsvpToken: 't',
        rsvpExpiresAt: new Date(Date.now() - 60_000), invitationStatus: 'confirmed', // 过期前已确认
        expertRole: '正选', expertName: '甲', isLead: false,
        rsvpRespondedAt: new Date(Date.now() - 120_000), invitationActorType: 'EXPERT',
        expertRespondedAt: new Date(Date.now() - 120_000), expertStatus: 'confirmed',
        project: {
          name: '测试项目', projectCode: 'PC-1', procurementMethod: '公开招标',
          openTime: new Date('2026-12-20T09:00:00Z'), projectManagementItemId: null,
          scope: '', qualification: '', riskNote: '', stage: 'SUBMIT',
          companyId: 'co-1', company: { name: '四川水发建设有限公司' },
        },
      });

      const res = await controller.rsvpVerify('t');

      // 只回状态位：status/expired/expiresAt/rsvpNo/作答方口径
      expect(res).toMatchObject({ status: 'confirmed', expired: true, rsvpNo: expect.any(String), invitationActorType: 'EXPERT' });
      // 身份与项目信息不再吐（过期链接持有人无需也不应再看到专家↔项目对应关系）
      for (const key of ['expertName', 'expertRole', 'companyName', 'openLocation', 'procurementMethod', 'openTime']) {
        expect(res).not.toHaveProperty(key);
      }
      // 连带：不过期才查的开标地点这次不查
      expect(prisma.companyPlace.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('I2 — RSVP 过期/婉拒路径阶段感知递补', () => {
    const future = new Date(Date.now() + 60_000);
    const past = new Date(Date.now() - 60_000);
    const mkBe = (overrides: Record<string, unknown> = {}) => ({
      id: 'be-1', projectId: 'p1', rsvpExpiresAt: past, invitationStatus: 'pending',
      expertRole: '正选', expertName: '甲', major: '水利', isLead: false, rsvpRespondedAt: null,
      ...overrides,
    });
    const project = {
      name: '测试项目', projectCode: 'PC-1', procurementMethod: '公开招标', openTime: null,
      projectManagementItemId: null, scope: '', qualification: '', riskNote: '',
    };

    it('rsvpVerify：过期+pending+终态项目（ARCHIVED）→ 409 PROJECT_CLOSED 且不写 declined', async () => {
      prisma.bidExpert.findUnique.mockResolvedValue(mkBe({ project: { ...project, stage: 'ARCHIVED' } }));
      await expect(controller.rsvpVerify('t')).rejects.toMatchObject({ response: { code: 'PROJECT_CLOSED' } });
      expect(prisma.bidExpert.updateMany).not.toHaveBeenCalled();
      expect(expertAdminService.maybeAutoPromote).not.toHaveBeenCalled();
    });

    it('rsvpVerify：过期+pending+EVALUATING → declined 照写、不递补（F6 后各阶段一律不递补）', async () => {
      prisma.bidExpert.findUnique.mockResolvedValue(mkBe({ project: { ...project, stage: 'EVALUATING' } }));
      await controller.rsvpVerify('t');
      expect(prisma.bidExpert.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ invitationStatus: 'declined' }),
      }));
      expect(expertAdminService.maybeAutoPromote).not.toHaveBeenCalled();
    });

    it('rsvpRespond：终态项目（ABORTED）婉拒 → 409 PROJECT_CLOSED 且不写 declined', async () => {
      prisma.bidExpert.findUnique.mockResolvedValue(mkBe({ rsvpExpiresAt: future }));
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'ABORTED' });
      await expect(controller.rsvpRespond('t', { status: 'declined' })).rejects.toMatchObject({ response: { code: 'PROJECT_CLOSED' } });
      expect(prisma.bidExpert.updateMany).not.toHaveBeenCalled();
      expect(expertAdminService.maybeAutoPromote).not.toHaveBeenCalled();
    });

    it('rsvpRespond：EVALUATING 婉拒 → declined 照写、不递补（F6 后各阶段一律不递补）', async () => {
      prisma.bidExpert.findUnique.mockResolvedValue(mkBe({ rsvpExpiresAt: future }));
      prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
      const res = await controller.rsvpRespond('t', { status: 'declined' });
      expect(prisma.bidExpert.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 'be-1', invitationStatus: 'pending' },
        data: expect.objectContaining({ invitationStatus: 'declined', invitationActorType: 'EXPERT', expertStatus: 'declined' }),
      }));
      expect(expertAdminService.maybeAutoPromote).not.toHaveBeenCalled();
      expect(res).not.toHaveProperty('promoted');
    });
  });
});
