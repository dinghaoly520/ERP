import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { ExpertExtractionService } from './expert-extraction.service';
import { PrismaService } from '../prisma/prisma.service';
import { ExpertExtractionAiService } from './expert-extraction-ai.service';
import { EmbeddingService } from '../local-ai/embedding.service';
import { CompanyScopeService } from '../company/company-scope';
import { ExpertCrossConflictService } from './expert-cross-conflict.service';

describe('ExpertExtractionService', () => {
  let service: ExpertExtractionService;
  let prisma: any;
  let extractionAi: any;
  let scopeMock: any;

  beforeEach(async () => {
    prisma = {
      user: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
        count: jest.fn().mockResolvedValue(0),
      },
      bidExpert: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        upsert: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        count: jest.fn().mockResolvedValue(0),
      },
      bidProject: {
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
      },
      bidRound: {
        count: jest.fn().mockResolvedValue(0),
      },
      expertEvaluation: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      expertProfile: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        upsert: jest.fn().mockResolvedValue({}),
      },
      bidSupervisionLog: {
        create: jest.fn().mockResolvedValue({}),
      },
      auditLog: {
        create: jest.fn().mockResolvedValue({}),
      },
      // 同时支持数组式（Promise.all）与函数式（执行回调）事务，使事务内逻辑真实运行
      $transaction: jest.fn().mockImplementation(async (arg: any) =>
        typeof arg === 'function' ? arg(prisma) : Promise.all(arg),
      ),
    };
    extractionAi = {
      explainSelection: jest.fn().mockResolvedValue({ analysis: 'ok', reasons: [], degraded: false }),
      getMetrics: jest.fn().mockReturnValue({ llmCalls: 0, llmErrors: 0, fallbackCount: 0 }),
      recordFallback: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: CompanyScopeService, useValue: { resolveScope: jest.fn().mockResolvedValue({ all: true }), filter: jest.fn().mockReturnValue({}), assertInScope: jest.fn(), stampFor: jest.fn().mockResolvedValue({}) } },
        ExpertExtractionService,
        { provide: PrismaService, useValue: prisma },
        { provide: ExpertExtractionAiService, useValue: extractionAi },
        { provide: EmbeddingService, useValue: { embed: jest.fn().mockResolvedValue([]) } },
        { provide: ExpertCrossConflictService, useValue: { checkCrossConflicts: jest.fn().mockResolvedValue([]) } },
      ],
    }).compile();

    service = module.get<ExpertExtractionService>(ExpertExtractionService);
    scopeMock = module.get(CompanyScopeService);
  });

  describe('previewExtraction（AI 规则降级回归）', () => {
    it('AI 抛错时应降级规则引擎并返回 engine=rules，仍产出抽取结果', async () => {
      prisma.bidProject = {
        findUnique: jest.fn().mockResolvedValue({
          id: 'p1', name: '测试项目', procurementMethod: '公开招标',
          scope: '水利枢纽施工', qualification: '', qualityRequirement: '', riskNote: '', budget: null,
          suppliers: [],
        }),
      };
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', displayName: '甲', isActive: true, expertProfile: { specialty: '施工', availability: '可用', entryStatus: 'ACTIVE', title: '高级工程师', employer: '川西分公司' }, bidExperts: [], _count: { bidExperts: 3 } },
        { id: 'u2', displayName: '乙', isActive: true, expertProfile: { specialty: '地质', availability: '可用', entryStatus: 'ACTIVE', title: '工程师', employer: '设计院' }, bidExperts: [], _count: { bidExperts: 1 } },
      ]);
      prisma.expertEvaluation.groupBy = jest.fn().mockResolvedValue([]);
      prisma.expertEvaluation.findMany.mockResolvedValue([]);
      prisma.bidExpert.findMany.mockResolvedValue([]);
      prisma.bidScoreRecord = { findMany: jest.fn().mockResolvedValue([]) };
      extractionAi.explainSelection.mockResolvedValue({ reasons: [], degraded: true, degradeReason: 'AI 服务不可用' });

      const res = await service.previewExtraction('p1', { projectId: 'p1', totalNeeded: 2, alternatives: 1, extractMode: 'merit_best' });
      expect(res.engine).toBe('rules');
      expect(extractionAi.recordFallback).toHaveBeenCalled();
      expect(res.selected.length).toBeGreaterThan(0);
      expect(res.model).toContain('Rules Engine');
      expect(res.analysis).toContain('综合评分'); // 确定性择优摘要，不再「⚠ AI 服务暂不可用」
      expect(res.analysis).not.toContain('⚠');
    });

    // A-129：配额区域/等级可选过滤——共享候选池 where 注入
    const setupA129 = () => {
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'p1', name: '测试项目', procurementMethod: '公开招标',
        scope: '水利枢纽施工', qualification: '', qualityRequirement: '', riskNote: '', budget: null,
        suppliers: [],
      });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', displayName: '甲', isActive: true, expertProfile: { specialty: '造价咨询', availability: '可用', entryStatus: 'ACTIVE', title: '高级工程师', employer: '川西分公司', regionCode: '510000', expertLevel: 'A' }, bidExperts: [], _count: { bidExperts: 3 } },
        { id: 'u2', displayName: '乙', isActive: true, expertProfile: { specialty: '地质', availability: '可用', entryStatus: 'ACTIVE', title: '工程师', employer: '设计院', regionCode: '510000', expertLevel: 'C' }, bidExperts: [], _count: { bidExperts: 1 } },
      ]);
      prisma.bidScoreRecord = { findMany: jest.fn().mockResolvedValue([]) };
      extractionAi.explainSelection.mockResolvedValue({ analysis: 'ok', reasons: [], degraded: false });
    };

    it('A-129：配额带 regionCode/expertLevel → 候选过滤 where 注入 expertProfile 两字段', async () => {
      setupA129();
      await service.previewExtraction('p1', { mode: 'manual', manualQuotas: [
        { specialty: '造价咨询', count: 3, regionCode: '510000', expertLevel: 'A,B' },
      ] } as any);
      expect(prisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ expertProfile: expect.objectContaining({
          regionCode: '510000', expertLevel: { in: ['A', 'B'] },
        }) }),
      }));
    });

    it('A-129：配额未带区域/等级 → where 不含两键（undefined 透传 prisma 即忽略，未填不过滤铁律）', async () => {
      setupA129();
      await service.previewExtraction('p1', { mode: 'manual', manualQuotas: [
        { specialty: '造价咨询', count: 3 },
      ] } as any);
      // D3a 精度：not.objectContaining({regionCode: expect.anything()}) 对 null/undefined 值漏放
      //（anything() 不匹配 null）——改断键整体不存在
      const where = prisma.user.findMany.mock.calls[0][0].where;
      expect(where.expertProfile).not.toHaveProperty('regionCode');
      expect(where.expertProfile).not.toHaveProperty('expertLevel');
    });

    // 多选配额（2026-10-13）：specialties/companyIds 并集池
    const setupMulti = () => {
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'p1', name: '测试项目', procurementMethod: '公开招标',
        scope: '水利枢纽施工', qualification: '', qualityRequirement: '', riskNote: '', budget: null,
        suppliers: [],
      });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', displayName: '甲', isActive: true, companyId: 'c1', expertProfile: { specialty: '水利工程', availability: '可用', entryStatus: 'ACTIVE', title: '高级工程师', employer: 'A院' }, bidExperts: [], _count: { bidExperts: 3 } },
        { id: 'u2', displayName: '乙', isActive: true, companyId: 'c1', expertProfile: { specialty: '水利水电工程', availability: '可用', entryStatus: 'ACTIVE', title: '工程师', employer: 'B院' }, bidExperts: [], _count: { bidExperts: 1 } },
        { id: 'u3', displayName: '丙', isActive: true, companyId: 'c2', expertProfile: { specialty: '水利水电工程', availability: '可用', entryStatus: 'ACTIVE', title: '工程师', employer: 'C院' }, bidExperts: [], _count: { bidExperts: 2 } },
        { id: 'u4', displayName: '丁', isActive: true, companyId: 'c3', expertProfile: { specialty: '造价咨询', availability: '可用', entryStatus: 'ACTIVE', title: '工程师', employer: 'D公司' }, bidExperts: [], _count: { bidExperts: 0 } },
      ]);
      prisma.bidScoreRecord = { findMany: jest.fn().mockResolvedValue([]) };
      extractionAi.explainSelection.mockResolvedValue({ analysis: 'ok', reasons: [], degraded: false });
    };

    it('多选专业：一行相近专业并桶，候选池=专业并集（跨专业抽满），requiredSpecialties 原样带数组', async () => {
      setupMulti();
      const res = await service.previewExtraction('p1', { mode: 'manual', manualQuotas: [
        { specialties: ['水利工程', '水利水电工程'], count: 3 },
      ] } as any);
      const names = res.selected.map(s => s.name);
      // 并集池=水利工程(甲) + 水利水电工程(乙/丙)，3 席抽满跨专业跨公司（丁=造价咨询不在池内）
      expect(res.selected).toHaveLength(3);
      expect(names).toEqual(expect.arrayContaining(['甲', '乙', '丙']));
      expect(names).not.toContain('丁');
      expect(res.requiredSpecialties[0].specialties).toEqual(['水利工程', '水利水电工程']);
    });

    it('多选公司：行内公司并集放行（c1+c2 均可抽），白名单 where 注入 companyId in', async () => {
      setupMulti();
      const res = await service.previewExtraction('p1', { mode: 'manual', manualQuotas: [
        { specialties: ['水利水电工程'], count: 2, companyIds: ['c1', 'c2'] },
      ] } as any);
      expect(prisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ companyId: { in: ['c1', 'c2'] } }),
      }));
      const names = res.selected.map(s => s.name);
      expect(names).toEqual(expect.arrayContaining(['乙', '丙']));
      expect(names).not.toContain('丁');
    });

    it('等额保底·池扩围（2026-10-20）：行限公司相关专业不足时放开公司、仍限本行专业补满', async () => {
      setupMulti();
      const res = await service.previewExtraction('p1', { mode: 'manual', manualQuotas: [
        { specialties: ['水利水电工程'], count: 2, companyIds: ['c2'] },
      ] } as any);
      // c2 仅有丙 1 人，且 c2 无其他专业候选 → 层④其他公司·本行专业补乙（c1，水利水电工程）
      expect(res.selected).toHaveLength(2);
      expect(res.selected.map(s => s.name).sort()).toEqual(['丙', '乙']);
    });

    it('分层补位优先级（2026-10-20 用户裁定）：同公司其他专业 先于 其他公司本专业', async () => {
      setupMulti();
      const res = await service.previewExtraction('p1', { mode: 'manual', manualQuotas: [
        { specialties: ['水利水电工程'], count: 2, companyIds: ['c1'] },
      ] } as any);
      // 层①乙（c1·水利水电工程）→ 层②无（D/E 均已在内）→ 层③甲（c1·水利工程=同公司其他专业）
      // ——丙（c2·同专业=其他公司）不得越级入选
      expect(res.selected).toHaveLength(2);
      expect(res.selected.map(s => s.name).sort()).toEqual(['乙', '甲']);
      expect(res.selected.map(s => s.name)).not.toContain('丙');
    });

    it('两行专业集合相同 → reconcile 并桶累加席数（requiredSpecialties 单行、标签为专业组）', async () => {
      setupMulti();
      const res = await service.previewExtraction('p1', { mode: 'manual', manualQuotas: [
        { specialties: ['水利水电工程'], count: 1 },
        { specialties: ['水利水电工程', '水利水电工程'], count: 1 }, // 同集合（含重复项）→ 并桶
      ] } as any);
      const normal = res.requiredSpecialties.filter(q => !q.employer);
      expect(normal).toHaveLength(1);
      expect(normal[0].count).toBe(2);
      expect(normal[0].specialties).toEqual(['水利水电工程']);
      expect(res.selected.map(s => s.name).sort()).toEqual(['丙', '乙']); // 乙/丙 均为该专业，随机抽 2 → 恰为两人
    });

    it('旧单值 specialty/companyId 兼容：归一化为单元素数组，行为与单选时代一致', async () => {
      setupMulti();
      const res = await service.previewExtraction('p1', { mode: 'manual', manualQuotas: [
        { specialty: '水利水电工程', count: 1, companyId: 'c2' },
      ] } as any);
      expect(res.selected.map(s => s.name)).toEqual(['丙']);
      expect(prisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ companyId: { in: ['c2'] } }),
      }));
    });

    it('A-129：多配额区域/等级不一致 → 并集过滤（regionCode in 合并 + expertLevel in 并集），返回 quotaFiltersApplied 说明', async () => {
      setupA129();
      const res = await service.previewExtraction('p1', { mode: 'manual', manualQuotas: [
        { specialty: '造价咨询', count: 2, regionCode: '510000', expertLevel: 'A' },
        { specialty: '地质', count: 2, regionCode: '530000', expertLevel: 'C' },
      ] } as any);
      expect(prisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ expertProfile: expect.objectContaining({
          regionCode: { in: ['510000', '530000'] }, expertLevel: { in: ['A', 'C'] },
        }) }),
      }));
      expect(res.quotaFiltersApplied).toEqual({
        regionCode: ['510000', '530000'],
        expertLevel: ['A', 'C'],
        note: '多配额区域/等级值不一致，候选池已按并集过滤',
      });
    });
  });

  describe('confirmExtraction（抽取确认：越权/回避/审计原子性）', () => {
    const dto = (experts: any[] = [{ userId: 'u1', expertName: '甲', major: '施工', isLead: true }]) =>
      ({ projectId: 'p1', experts, candidates: [] }) as any;

    it('缺少操作人应拒绝，且不进入事务（绝不静默跳过审计）', async () => {
      await expect(service.confirmExtraction('p1', dto())).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('停用专家被资格复核拒绝（EXPERT_INELIGIBLE），不写审计', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '项目', suppliers: [] });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', role: 'bid_expert', isActive: false, expertProfile: { availability: '停用' }, bidExperts: [] },
      ]);
      await expect(service.confirmExtraction('p1', dto(), 'op1')).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });

    it('已分配本项目的专家重复确认 → 替换式重写（非追加只清正选；候补行保留——2026-12-03 主名单重抽不销毁已通知候补）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '项目', suppliers: [] });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', role: 'bid_expert', isActive: true, expertProfile: { availability: '可用', entryStatus: 'ACTIVE' }, bidExperts: [{ id: 'be1' }] },
      ]);
      const res = await service.confirmExtraction('p1', dto(), 'op1');
      expect(res.success).toBe(true);
      expect(prisma.bidExpert.deleteMany).toHaveBeenCalledWith({ where: { projectId: 'p1', expertRole: '正选' } });
      expect(prisma.bidExpert.deleteMany).not.toHaveBeenCalledWith({ where: { projectId: 'p1' } });
      expect(prisma.bidExpert.upsert).toHaveBeenCalled();
    });

    it('2026-10-30 裁定：公司闸改留痕放行——非 admin 视野+白名单外跨公司专家不再 403，审计记 outOfCompanyWhitelist（配额符合即放行，防死局）', async () => {
      // 复现：配额「不限公司」全库抽取 + 需求方代表公司注入白名单（companyIds 非空）→
      // 旧闸对整组跨公司专家 403 COMPANY_SCOPE_FORBIDDEN，叠加「进步骤2禁回1」成死局
      scopeMock.resolveScope.mockResolvedValue({ all: false, companyIds: ['c-own'] });
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '项目', stage: 'SUBMIT', suppliers: [] });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', role: 'bid_expert', isActive: true, companyId: 'c-other', expertProfile: { availability: '可用', entryStatus: 'ACTIVE' }, bidExperts: [] },
      ]);
      const res = await service.confirmExtraction('p1', {
        projectId: 'p1', companyIds: ['c-rep'],
        experts: [{ userId: 'u1', expertName: '甲', major: '地质' }], candidates: [],
      } as any, 'op1');
      expect(res.success).toBe(true);
      expect(prisma.bidExpert.upsert).toHaveBeenCalled();
      expect(prisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          details: expect.objectContaining({
            outOfCompanyWhitelist: [{ userId: 'u1', name: '甲', companyId: 'c-other' }],
          }),
        }),
      }));
    });

    it('工作单位关联投标供应商被回避拒绝（EXPERT_CONFLICT）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'p1', name: '项目',
        suppliers: [{ supplier: { name: '川西建设' }, supplierName: '川西建设', confirmStatus: 'CONFIRMED' }],
      });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', role: 'bid_expert', isActive: true, expertProfile: { availability: '可用', entryStatus: 'ACTIVE', employer: '川西建设公司' }, bidExperts: [] },
      ]);
      await expect(service.confirmExtraction('p1', dto(), 'op1')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('P1-5：回避口径含「已投递但尚未确认开标」的供应商（开标前抽取不再空集）', async () => {
      // 已投递 / confirmStatus=PENDING——旧口径(confirmStatus===CONFIRMED)恒空集，回避形同虚设
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'p1', name: '项目',
        suppliers: [
          { supplier: { name: '川西建设' }, supplierName: '川西建设', submitStatus: '已提交', confirmStatus: 'PENDING' },
          { supplier: { name: '待投递公司' }, supplierName: '待投递公司', submitStatus: '待提交', confirmStatus: 'PENDING' },
        ],
      });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', role: 'bid_expert', isActive: true, expertProfile: { availability: '可用', entryStatus: 'ACTIVE', employer: '川西建设公司' }, bidExperts: [] },
      ]);
      await expect(service.confirmExtraction('p1', dto(), 'op1')).rejects.toMatchObject({
        response: { code: 'EXPERT_CONFLICT' },
      });
    });

    it('P1-7：isPurchaserRepresentative 标识随抽取确认持久化（默认 false）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '项目', stage: 'SUBMIT', suppliers: [] });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', role: 'bid_expert', isActive: true, expertProfile: { availability: '可用', entryStatus: 'ACTIVE' }, bidExperts: [] },
      ]);
      await service.confirmExtraction('p1', {
        projectId: 'p1',
        experts: [{ userId: 'u1', expertName: '甲', major: '采购', isPurchaserRepresentative: true }],
      } as any, 'op1');
      expect(prisma.bidExpert.upsert).toHaveBeenCalledWith(expect.objectContaining({
        create: expect.objectContaining({ isPurchaserRepresentative: true }),
        update: expect.objectContaining({ isPurchaserRepresentative: true }),
      }));
    });

    it('P1-6：项目已进入评标阶段时禁非追加重抽（deleteMany 会摧毁评分/签字状态）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '项目', stage: 'EVALUATING', suppliers: [] });
      await expect(service.confirmExtraction('p1', dto(), 'op1'))
        .rejects.toMatchObject({ response: { code: 'RE_EXTRACTION_LOCKED' } });
      expect(prisma.bidExpert.deleteMany).not.toHaveBeenCalled();
    });

    it('P1-6：评标阶段追加模式（append）仍放行补选', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '项目', stage: 'EVALUATING', suppliers: [] });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', role: 'bid_expert', isActive: true, expertProfile: { availability: '可用', entryStatus: 'ACTIVE' }, bidExperts: [] },
      ]);
      const res = await service.confirmExtraction('p1', { projectId: 'p1', experts: [{ userId: 'u1', expertName: '甲', major: '造价' }], candidates: [], append: true } as any, 'op1');
      expect(res.success).toBe(true);
      expect(prisma.bidExpert.deleteMany).not.toHaveBeenCalled();
    });

    it('P1-6：SUBMIT 阶段整体重抽仍允许（正常补抽场景）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '项目', stage: 'SUBMIT', suppliers: [] });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', role: 'bid_expert', isActive: true, expertProfile: { availability: '可用', entryStatus: 'ACTIVE' }, bidExperts: [] },
      ]);
      const res = await service.confirmExtraction('p1', dto(), 'op1');
      expect(res.success).toBe(true);
    });

    it('I6：ABORTED（流标）非追加重抽 → 409 RE_EXTRACTION_LOCKED（deleteMany 会抹掉已签到/评分证据行）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '项目', stage: 'ABORTED', suppliers: [] });
      await expect(service.confirmExtraction('p1', dto(), 'op1'))
        .rejects.toMatchObject({ response: { code: 'RE_EXTRACTION_LOCKED' } });
      expect(prisma.bidExpert.deleteMany).not.toHaveBeenCalled();
    });

    it('I6：终态项目（ARCHIVED）追加补选 → 409 PROJECT_CLOSED（死项目上不铸新邀请行）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '项目', stage: 'ARCHIVED', suppliers: [] });
      await expect(service.confirmExtraction('p1', {
        projectId: 'p1', experts: [{ userId: 'u1', expertName: '甲', major: '造价' }], candidates: [], append: true,
      } as any, 'op1')).rejects.toMatchObject({ response: { code: 'PROJECT_CLOSED' } });
      expect(prisma.bidExpert.upsert).not.toHaveBeenCalled();
    });

    it('I6：EVALUATING 追加带 isLead 的专家 → 先清现有组长（防 append 铸双组长，镜像 setLeader）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '项目', stage: 'EVALUATING', suppliers: [] });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', role: 'bid_expert', isActive: true, expertProfile: { availability: '可用', entryStatus: 'ACTIVE' }, bidExperts: [] },
      ]);
      const res = await service.confirmExtraction('p1', {
        projectId: 'p1', experts: [{ userId: 'u1', expertName: '甲', major: '造价', isLead: true }], candidates: [], append: true,
      } as any, 'op1');
      expect(res.success).toBe(true);
      expect(prisma.bidExpert.updateMany).toHaveBeenCalledWith({ where: { projectId: 'p1', isLead: true }, data: { isLead: false } });
    });

    it('I6：追加不带 isLead → 不触发清组长（既有 append 补选口径不变）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '项目', stage: 'EVALUATING', suppliers: [] });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', role: 'bid_expert', isActive: true, expertProfile: { availability: '可用', entryStatus: 'ACTIVE' }, bidExperts: [] },
      ]);
      const res = await service.confirmExtraction('p1', {
        projectId: 'p1', experts: [{ userId: 'u1', expertName: '甲', major: '造价' }], candidates: [], append: true,
      } as any, 'op1');
      expect(res.success).toBe(true);
      expect(prisma.bidExpert.updateMany).not.toHaveBeenCalled();
    });

    it('F8：dto 带 totalSeats → 落 BidProject.committeeSeats（服务端不超编闸权威来源）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '项目', suppliers: [] });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', role: 'bid_expert', isActive: true, expertProfile: { availability: '可用', entryStatus: 'ACTIVE' }, bidExperts: [] },
      ]);
      const res = await service.confirmExtraction('p1', { projectId: 'p1', totalSeats: 3, experts: [{ userId: 'u1', expertName: '甲', major: '造价' }], candidates: [] } as any, 'op1');
      expect(res.success).toBe(true);
      expect(prisma.bidProject.update).toHaveBeenCalledWith({ where: { id: 'p1' }, data: { committeeSeats: 3 } });
    });

    it('F8-2：写入后非婉拒正选超过核定席位 → 409 SEAT_OVERBOOKED（事务回滚，双填超编打不穿）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '项目', suppliers: [], committeeSeats: 3 });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', role: 'bid_expert', isActive: true, expertProfile: { availability: '可用', entryStatus: 'ACTIVE' }, bidExperts: [] },
      ]);
      prisma.bidExpert.count.mockResolvedValue(4); // 在册 4 > 核定 3
      await expect(service.confirmExtraction('p1', { projectId: 'p1', experts: [{ userId: 'u1', expertName: '甲', major: '造价' }], candidates: [], append: true } as any, 'op1'))
        .rejects.toMatchObject({ response: { code: 'SEAT_OVERBOOKED' } });
    });

    it('F8-2：恰好满员（=席位）放行；committeeSeats 未落值（null）时闸门不生效', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '项目', suppliers: [], committeeSeats: null });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', role: 'bid_expert', isActive: true, expertProfile: { availability: '可用', entryStatus: 'ACTIVE' }, bidExperts: [] },
      ]);
      const res = await service.confirmExtraction('p1', { projectId: 'p1', totalSeats: 3, experts: [{ userId: 'u1', expertName: '甲', major: '造价' }], candidates: [] } as any, 'op1');
      expect(res.success).toBe(true);
      expect(prisma.bidExpert.count).toHaveBeenCalledWith({ where: { projectId: 'p1', expertRole: '正选', invitationStatus: { not: 'declined' } } });
    });

    it('F4：候补写入撞现任正选行 → 400 EXPERT_ROLE_CHANGED（拦快照旧候补名单重确认打回转正者）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '项目', suppliers: [] });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', role: 'bid_expert', isActive: true, expertProfile: { availability: '可用', entryStatus: 'ACTIVE' }, bidExperts: [] },
      ]);
      // u1 已是正选（SWAP_IN 转正后），快照旧候补名单仍含 u1
      prisma.bidExpert.findUnique.mockResolvedValue({ expertRole: '正选' });
      await expect(service.confirmExtraction('p1', {
        projectId: 'p1', experts: [],
        candidates: [{ userId: 'u1', expertName: '甲', major: '造价' }], append: true,
      } as any, 'op1')).rejects.toMatchObject({ response: { code: 'EXPERT_ROLE_CHANGED' } });
    });

    it('成功抽取应写入 BidExpert 与审计日志（同一事务）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '项目', suppliers: [] });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', role: 'bid_expert', isActive: true, expertProfile: { availability: '可用', entryStatus: 'ACTIVE', employer: '设计院' }, bidExperts: [] },
      ]);
      const res = await service.confirmExtraction('p1', dto(), 'op1');
      expect(res.success).toBe(true);
      expect(prisma.bidExpert.upsert).toHaveBeenCalled();
      expect(prisma.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ userId: 'op1', action: 'EXPERT_EXTRACTION_CONFIRMED', resourceId: 'p1' }),
        }),
      );
      expect(prisma.$transaction).toHaveBeenCalled();
    });
  });

  describe('previewExtraction（分层补位透明化，2026-11-13）', () => {
    it('本专业可用不足→其他专业补位：选中人带补位理由，backfills 列出补位明细', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'p1', name: '测试项目', procurementMethod: '公开招标',
        scope: '水利枢纽施工', qualification: '', qualityRequirement: '', riskNote: '', budget: null,
        suppliers: [],
      });
      // 地质 1 人 + 施工 1 人（同公司）——配额要地质×2：第②层后仅 1 人，第③层补入施工
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', displayName: '地质甲', isActive: true, expertProfile: { specialty: '地质', availability: '可用', entryStatus: 'ACTIVE', title: '高工', employer: '设计院' }, bidExperts: [], _count: { bidExperts: 1 } },
        { id: 'u2', displayName: '施工乙', isActive: true, expertProfile: { specialty: '施工', availability: '可用', entryStatus: 'ACTIVE', title: '工程师', employer: '设计院' }, bidExperts: [], _count: { bidExperts: 1 } },
      ]);
      prisma.expertEvaluation.groupBy = jest.fn().mockResolvedValue([]);
      prisma.expertEvaluation.findMany.mockResolvedValue([]);
      prisma.bidExpert.findMany.mockResolvedValue([]);
      prisma.bidScoreRecord = { findMany: jest.fn().mockResolvedValue([]) };
      extractionAi.explainSelection.mockResolvedValue({ reasons: [], degraded: true, degradeReason: 'AI 不可用' });

      const res = await service.previewExtraction('p1', {
        projectId: 'p1', totalNeeded: 2, alternatives: 0, extractMode: 'random',
        manualQuotas: [{ specialties: ['地质'], count: 2, companyIds: [] }],
      } as never);

      expect(res.selected).toHaveLength(2);
      const backfilled = res.selected.find((s: any) => s.userId === 'u2');
      expect(backfilled?.reason).toContain('分层补位');
      expect(res.backfills).toEqual([
        expect.objectContaining({ quota: '地质', name: '施工乙', actualSpecialty: '施工' }),
      ]);
    });
  });

describe('同日冲突硬排除（2026-11-16 用户裁定：同日已有评标项目即不可抽，推翻 2026-09-20「同日双标合法」信息级预告口径）', () => {
  const setup = (u1BidExperts: any[]) => {
    prisma.bidProject.findUnique.mockResolvedValue({
      id: 'p1', name: '本项目', procurementMethod: '公开招标',
      openTime: new Date('2026-11-20T09:00:00'),
      scope: '水利枢纽施工', qualification: '', qualityRequirement: '', riskNote: '', budget: null,
      suppliers: [],
    });
    prisma.user.findMany.mockResolvedValue([
      { id: 'u1', displayName: '甲', isActive: true, expertProfile: { specialty: '施工', availability: '可用', entryStatus: 'ACTIVE', title: '高级工程师', employer: 'A司' }, bidExperts: u1BidExperts, _count: { bidExperts: 3 } },
      { id: 'u2', displayName: '乙', isActive: true, expertProfile: { specialty: '施工', availability: '可用', entryStatus: 'ACTIVE', title: '工程师', employer: 'B司' }, bidExperts: [], _count: { bidExperts: 0 } },
    ]);
    prisma.expertEvaluation.groupBy = jest.fn().mockResolvedValue([]);
    prisma.expertEvaluation.findMany.mockResolvedValue([]);
    prisma.bidExpert.findMany.mockResolvedValue([]);
    prisma.bidScoreRecord = { findMany: jest.fn().mockResolvedValue([]) };
    extractionAi.explainSelection.mockResolvedValue({ analysis: 'ok', reasons: [], degraded: false });
  };

  it('preview：候选已有与本项目同日开标的在途项目 → 不入候选池（同日不同时段也排除）', async () => {
    setup([{ project: { openTime: new Date('2026-11-20T15:00:00'), projectCode: 'X-1' } }]);
    const res = await service.previewExtraction('p1', { projectId: 'p1', totalNeeded: 2, alternatives: 0, extractMode: 'merit_best' });
    expect(res.candidatePool.map((c: any) => c.userId)).toEqual(['u2']);
  });

  it('preview：不同日在途项目不影响入池', async () => {
    setup([{ project: { openTime: new Date('2026-11-21T09:00:00'), projectCode: 'X-2' } }]);
    const res = await service.previewExtraction('p1', { projectId: 'p1', totalNeeded: 2, alternatives: 0, extractMode: 'merit_best' });
    expect(res.candidatePool.map((c: any) => c.userId)).toContain('u1');
  });

  it('confirm：专家已有同日其他项目 → 400 EXPERT_SAME_DAY_CONFLICT（竞态兜底，preview 后被抢占也拦得住）', async () => {
    prisma.bidProject.findUnique.mockResolvedValue({
      id: 'p1', name: '本项目', stage: 'SUBMIT',
      openTime: new Date('2026-11-20T09:00:00'),
      suppliers: [],
    });
    prisma.user.findMany.mockResolvedValue([
      { id: 'u1', role: 'bid_expert', isActive: true, expertProfile: { availability: '可用', entryStatus: 'ACTIVE' }, bidExperts: [] },
    ]);
    // 资格复核通过后、同日冲突查得他项目 → 拒绝且不写 BidExpert
    prisma.bidExpert.findMany.mockResolvedValue([
      { project: { openTime: new Date('2026-11-20T14:00:00'), name: '他项目' } },
    ]);
    await expect(service.confirmExtraction('p1', {
      projectId: 'p1',
      experts: [{ userId: 'u1', expertName: '甲', major: '施工', isLead: true }], candidates: [],
    } as any, 'op1')).rejects.toMatchObject({ response: { code: 'EXPERT_SAME_DAY_CONFLICT' } });
    expect(prisma.bidExpert.upsert).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  describe('E1（2026-11-19 第一波·方案A）：抽取池人口口径对齐派生分母（弃「可用」等值闸）', () => {
    const setupPool = () => {
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'p1', name: '测试项目', procurementMethod: '公开招标',
        scope: '水利枢纽施工', qualification: '', qualityRequirement: '', riskNote: '', budget: null,
        suppliers: [],
      });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', displayName: '甲', isActive: true, expertProfile: { specialty: '造价咨询', availability: '占用', entryStatus: 'ACTIVE', title: '高工', employer: 'A院' }, bidExperts: [], _count: { bidExperts: 0 } },
      ]);
      prisma.expertEvaluation.groupBy.mockResolvedValue([]);
      prisma.expertEvaluation.findMany.mockResolvedValue([]);
      prisma.bidExpert.findMany.mockResolvedValue([]);
      prisma.bidScoreRecord = { findMany: jest.fn().mockResolvedValue([]) };
      extractionAi.explainSelection.mockResolvedValue({ analysis: 'ok', reasons: [], degraded: false });
    };

    it('preview：候选池 where=ACTIVE+非停用（存量「占用」脏行不再被等值闸踢出池——在途冲突由闸1/闸2把关）', async () => {
      setupPool();
      await service.previewExtraction('p1', { mode: 'manual', manualQuotas: [{ specialty: '造价咨询', count: 3 }] } as any);
      const where = prisma.user.findMany.mock.calls[0][0].where;
      expect(where.expertProfile.entryStatus).toBe('ACTIVE');
      expect(where.expertProfile.availability).toEqual({ not: '停用' });
    });

    it('confirm：存量「占用」专家资格过（不再 EXPERT_INELIGIBLE——镜像脏行不再拦确认）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '项目', suppliers: [] });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', role: 'bid_expert', isActive: true, expertProfile: { availability: '占用', entryStatus: 'ACTIVE' }, bidExperts: [] },
      ]);
      const res = await service.confirmExtraction('p1', { projectId: 'p1', experts: [{ userId: 'u1', expertName: '甲', major: '造价', isLead: true }], candidates: [] } as any, 'op1');
      expect(res.success).toBe(true);
    });

    it('confirm：「停用」专家（账号启用）仍拒 EXPERT_INELIGIBLE（人口过滤语义保留——临时代表/退库不入池）', async () => {
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', name: '项目', suppliers: [] });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', role: 'bid_expert', isActive: true, expertProfile: { availability: '停用', entryStatus: 'ACTIVE' }, bidExperts: [] },
      ]);
      await expect(service.confirmExtraction('p1', { projectId: 'p1', experts: [{ userId: 'u1', expertName: '甲', major: '造价' }], candidates: [] } as any, 'op1')).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('reconcileSpecialties — 同键多行合并的公司白名单（2026-11-30 修复）', () => {
    it('不同公司同专业两行合并：公司白名单取并集、席数累加——后行公司不得静默丢弃（实录：水利×4亭子口+×2集团 曾只剩亭子口，集团专家从未入池，4 人被迫跨专业补位）', () => {
      const out = (service as any).reconcileSpecialties(
        [
          { specialty: '水利工程', specialties: ['水利工程'], companyIds: ['tz'], count: 4 },
          { specialty: '水利工程', specialties: ['水利工程'], companyIds: ['jt'], count: 2 },
        ],
        [{ specialty: '水利工程' }],
      );
      expect(out).toHaveLength(1);
      expect(out[0].count).toBe(6);
      expect([...out[0].companyIds].sort()).toEqual(['jt', 'tz']);
    });

    it('不限专业多行合并：空专业桶直通分支同病灶同修——companyIds 同样取并集', () => {
      const out = (service as any).reconcileSpecialties(
        [
          { specialty: '', specialties: [], companyIds: ['a'], count: 3 },
          { specialty: '', specialties: [], companyIds: ['b'], count: 2 },
        ],
        [{ specialty: '造价咨询' }],
      );
      expect(out).toHaveLength(1);
      expect(out[0].count).toBe(5);
      expect([...out[0].companyIds].sort()).toEqual(['a', 'b']);
    });

    it('不同专业的行不合并，各行公司约束原样保留', () => {
      const out = (service as any).reconcileSpecialties(
        [
          { specialty: '水利工程', specialties: ['水利工程'], companyIds: ['a'], count: 2 },
          { specialty: '地质勘查', specialties: ['地质勘查'], companyIds: ['b'], count: 1 },
        ],
        [{ specialty: '水利工程' }, { specialty: '地质勘查' }],
      );
      expect(out).toHaveLength(2);
      expect(out.find((q: any) => q.specialties[0] === '水利工程').companyIds).toEqual(['a']);
      expect(out.find((q: any) => q.specialties[0] === '地质勘查').companyIds).toEqual(['b']);
    });
  });

  describe('previewExtraction（AI 解释与抽签解耦，2026-12-18）', () => {
    const setupBasic = () => {
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'p1', name: '测试项目', procurementMethod: '公开招标',
        scope: '水利枢纽施工', qualification: '', qualityRequirement: '', riskNote: '', budget: null,
        suppliers: [],
      });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', displayName: '甲', isActive: true, expertProfile: { specialty: '施工', availability: '可用', entryStatus: 'ACTIVE', title: '高级工程师', employer: '川西分公司' }, bidExperts: [], _count: { bidExperts: 3 } },
        { id: 'u2', displayName: '乙', isActive: true, expertProfile: { specialty: '地质', availability: '可用', entryStatus: 'ACTIVE', title: '工程师', employer: '设计院' }, bidExperts: [], _count: { bidExperts: 1 } },
        { id: 'u3', displayName: '丙', isActive: true, expertProfile: { specialty: '施工', availability: '可用', entryStatus: 'ACTIVE', title: '教授级高级工程师', employer: '乙院' }, bidExperts: [], _count: { bidExperts: 2 } },
      ]);
      prisma.bidScoreRecord = { findMany: jest.fn().mockResolvedValue([]) };
      prisma.expertEvaluation.findMany.mockResolvedValue([
        { expertUserId: 'u1', overallGrade: 'A', attendanceGrade: 'A', qualityGrade: 'A', disciplineGrade: 'A', createdAt: new Date() },
      ]);
    };

    it('AI 在抽签后调用：explainSelection 收到的 people 恰为中选+候补、带角色与配额标签', async () => {
      setupBasic();
      extractionAi.explainSelection.mockResolvedValue({ analysis: 'a', reasons: [], degraded: false });
      const res = await service.previewExtraction('p1', { projectId: 'p1', totalNeeded: 2, alternatives: 1, extractMode: 'merit_best', manualQuotas: [{ specialties: ['施工'], count: 2 }] } as any);
      expect(extractionAi.explainSelection).toHaveBeenCalledTimes(1);
      const people = extractionAi.explainSelection.mock.calls[0][2];
      const drawnIds = [...res.selected.map((s: any) => s.userId), ...res.alternatives.map((s: any) => s.userId)];
      expect(people.map((p: any) => p.id).sort()).toEqual([...drawnIds].sort());
      expect(people.every((p: any) => p.role === '正选' || p.role === '候补')).toBe(true);
      expect(people.every((p: any) => typeof p.quotaLabel === 'string')).toBe(true);
    });

    it('AI 理由全覆盖：engine=deepseek、理由写回中选行、aiReasons.covered=total', async () => {
      setupBasic();
      extractionAi.explainSelection.mockImplementation(async (_pj: any, _c: string, people: any[]) => ({
        analysis: '组队分析',
        reasons: people.map(p => ({ id: p.id, reason: `契合${p.specialty}` })),
        degraded: false,
      }));
      const res = await service.previewExtraction('p1', { projectId: 'p1', totalNeeded: 2, alternatives: 1, extractMode: 'merit_best', manualQuotas: [{ specialties: ['施工'], count: 2 }] } as any);
      expect(res.engine).toBe('deepseek');
      expect(res.selected.every((s: any) => s.reason.startsWith('契合'))).toBe(true);
      expect(res.aiReasons.covered).toBe(res.aiReasons.total);
      expect(res.aiReasons.total).toBe(res.selected.length + res.alternatives.length);
    });

    it('部分理由：缺者行内兜底「契合说明暂缺」、engine 仍 deepseek、不整体降级', async () => {
      setupBasic();
      extractionAi.explainSelection.mockResolvedValue({ analysis: '组队分析', reasons: [], degraded: false });
      const res = await service.previewExtraction('p1', { projectId: 'p1', totalNeeded: 2, alternatives: 1, extractMode: 'merit_best', manualQuotas: [{ specialties: ['施工'], count: 2 }] } as any);
      expect(res.engine).toBe('deepseek');
      expect(res.aiReasons.covered).toBe(0);
      expect(res.selected.every((s: any) => s.reason.includes('契合说明暂缺'))).toBe(true);
    });

    it('随机模式降级：analysis 为随机公平口径（不带 ⚠ 与「请稍后重试」）', async () => {
      setupBasic();
      extractionAi.explainSelection.mockResolvedValue({ reasons: [], degraded: true, degradeReason: '超时' });
      const res = await service.previewExtraction('p1', { projectId: 'p1', totalNeeded: 2, extractMode: 'random', manualQuotas: [{ specialties: [], count: 2 }] } as any);
      expect(res.engine).toBe('rules');
      expect(res.analysis).toContain('随机');
      expect(res.analysis).not.toContain('⚠');
      expect(res.analysis).not.toContain('请稍后重试');
    });
  });

});
});
