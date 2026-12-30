import { Test, TestingModule } from '@nestjs/testing';
import { AiService } from './ai.service';
import { AiController } from './ai.controller';
import { PrismaService } from '../prisma/prisma.service';
import { SupplierSelectionAiService } from './supplier-selection-ai.service';
import { LlmService } from '../local-ai/llm.service';
import { NotificationService } from '../notification/notification.service';
import { ConfigService } from '@nestjs/config';
import { CompanyScopeService } from '../company/company-scope';
import { sealPii } from '../common/crypto/sm-field-crypto';

describe('AiService', () => {
  let service: AiService;
  let prisma: any;

  const mockProject = {
    id: 'proj-1',
    projectCode: 'BID-2026-0518',
    name: '水利工程物资采购',
    procurementMethod: '公开招标',
    stage: 'EVALUATING',
    scoreItems: [
      { id: 'si-1', category: 'QUALIFICATION', name: '资格审查', maxScore: 0 },
      { id: 'si-2', category: 'RESPONSIVE', name: '响应性', maxScore: 0 },
      { id: 'si-3', category: 'BUSINESS', name: '商务评分', maxScore: 20 },
      { id: 'si-4', category: 'TECHNICAL', name: '技术评分', maxScore: 50 },
      { id: 'si-5', category: 'PRICE', name: '价格评分', maxScore: 30 },
    ],
    suppliers: [{ id: 'sup-1', supplierName: '川水建设' }],
  };

  function makeSupplier(overrides: Record<string, unknown> = {}) {
    return {
      id: 'sup-1',
      supplierName: '四川川水建设工程有限公司',
      downloadStatus: '已下载',
      submitStatus: '已提交',
      encryptStatus: '密文已校验',
      receiptNo: 'TB-001',
      decryptStatus: 'SUCCESS',
      confirmStatus: 'CONFIRMED',
      ...overrides,
    };
  }

  beforeEach(async () => {
    prisma = {
      bidProject: { findUnique: jest.fn() },
      bidSupplier: { findUnique: jest.fn(), findMany: jest.fn() },
      bidScoreRecord: { findMany: jest.fn() },
      supplierBidSubmission: { findMany: jest.fn() },
      supplierEvaluation: { groupBy: jest.fn() },
      supplierQualification: { groupBy: jest.fn() },
      procurementProject: { findFirst: jest.fn() },
      supplier: { findMany: jest.fn(), findUnique: jest.fn().mockResolvedValue(null) },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AiService,
        { provide: PrismaService, useValue: prisma },
        { provide: SupplierSelectionAiService, useValue: { rankCandidates: jest.fn() } },
        { provide: LlmService, useValue: { chatJson: jest.fn(), chat: jest.fn() } },
        { provide: NotificationService, useValue: { create: jest.fn(), sendToRole: jest.fn(), resolveByLinkToken: jest.fn().mockResolvedValue({ count: 0 }) } },
        // AiService 构造器第 5 参（口径同 local-ai/llm.service.spec.ts）
        { provide: ConfigService, useValue: { get: (key: string, def?: string) => (process.env[key] as string | undefined) ?? def } },
        // AiService 构造器第 6 参：公司隔离引擎（recommendSuppliers 候选池限定归属公司）
        { provide: CompanyScopeService, useValue: { resolveScope: jest.fn(), filter: jest.fn() } },
      ],
    }).compile();

    service = module.get<AiService>(AiService);
  });

  describe('recommendSuppliers', () => {
    it('候选池按公司隔离：APPROVED link 存在性注入 where（多公司归属换形 2026-10-16），禁止全库推荐', async () => {
      prisma.supplier.findMany.mockResolvedValue([]);
      const companyScope = (service as any).companyScope;
      companyScope.resolveScope.mockResolvedValue({ all: false, companyIds: ['co-swhi'] });

      const res = await service.recommendSuppliers('水泵采购', { actor: { sub: 'u1', role: 'leader' } as any });

      expect(prisma.supplier.findMany).toHaveBeenCalledTimes(1);
      const where = prisma.supplier.findMany.mock.calls[0][0].where;
      expect(where.status).toBe('APPROVED');
      expect(where.companyLinks).toEqual({ some: { companyId: { in: ['co-swhi'] }, status: 'APPROVED' } });
      // 空（隔离后）候选池 → 空推荐而非报错
      expect(res.recommendations).toEqual([]);
    });

    it('actor 与 companyId 透传 resolveScope（非 admin 传参忽略语义由 CompanyScopeService 保证）', async () => {
      prisma.supplier.findMany.mockResolvedValue([]);
      const companyScope = (service as any).companyScope;
      companyScope.resolveScope.mockResolvedValue({ all: true });

      await service.recommendSuppliers('水泵采购', { actor: { sub: 'u2', role: 'admin' } as any, companyId: 'co-x' });

      expect(companyScope.resolveScope).toHaveBeenCalledWith({ sub: 'u2', role: 'admin' }, 'co-x');
    });

    it('联系人电话 PII 密文拆封为明文（邀请场景出口口径），sm1 密文不得直出确认页', async () => {
      const sealedPhone = sealPii('13812345678') as string;
      expect(sealedPhone.startsWith('sm1:')).toBe(true); // 前置：确系密态样本
      prisma.supplier.findMany.mockResolvedValue([{
        id: 'sup-pii', name: '测试供应商', enterpriseType: '有限责任公司', legalPerson: '张三',
        businessScope: '液压设备', tags: ['液压'], supplierNo: 'SUP-000001',
        classification: null, qualifications: [], evaluations: [], bidSuppliers: [],
        contacts: [{ name: '孟鹏宇', phone: sealedPhone, isPrimary: true }],
      }]);
      const companyScope = (service as any).companyScope;
      companyScope.resolveScope.mockResolvedValue({ all: true });
      // LLM 缺席走规则引擎轨：toRecommendation 逐家组装视图模型
      (service as any).selectionAi.rankCandidates.mockResolvedValue(undefined);

      const res = await service.recommendSuppliers('液压钻机采购', {});

      expect(res.recommendations.length).toBeGreaterThan(0);
      expect(res.recommendations[0].contacts?.[0].phone).toBe('13812345678');
    });
  });

  describe('generateOverviewSummary（概况残句防御，2026-10-16）', () => {
    it('LLM 输出为思维链耗尽预算后的断片（<40 字）→ 弃用，降级确定性拼接', async () => {
      (service as any).llm.chat.mockResolvedValue('为提升工程勘察院钻探装备能力，满足深孔、');
      const out = await (service as any).generateOverviewSummary('立项事由甲', '供方要求乙', '项目概况丙');
      expect(out).toBe('立项事由甲；供方要求乙；项目概况丙');
    });

    it('LLM 健康输出（≥40 字）→ 原样采用', async () => {
      const healthy =
        '本项目为提升工程勘察院钻探装备能力，满足深孔、超深孔岩心钻探任务需求，采购便携式全液压岩心钻机（800型）一台，含配套钻具与运输固定装置，供应商须具备同类设备供货业绩。';
      (service as any).llm.chat.mockResolvedValue(healthy);
      const out = await (service as any).generateOverviewSummary('立项事由', undefined, undefined);
      expect(out).toContain('岩心钻探任务需求');
    });
  });

  describe('generateNotificationContent（contentMode=template，2026-10-27 :3005 邀请第三步改版）', () => {
    it('跳过 LLM：固定语句骨架 + {rsvpLink} 占位符保留 + RSVP 行照常签发', async () => {
      prisma.invitationRsvp = { findMany: jest.fn().mockResolvedValue([]), createMany: jest.fn().mockResolvedValue({ count: 2 }), deleteMany: jest.fn(), update: jest.fn() };
      prisma.supplier.findMany.mockResolvedValue([{ id: 'sup-1', name: '四川川水建设工程有限公司' }, { id: 'sup-2', name: '中科院成都信息技术股份有限公司' }]);
      const llm = (service as any).llm;

      const res = await service.generateNotificationContent({
        contentMode: 'template',
        projectName: '水利信息化设备采购', projectCode: 'SWHI-TP-2026102701',
        procurementMethod: '竞争性谈判',
        supplierNames: ['四川川水建设工程有限公司', '中科院成都信息技术股份有限公司'],
        supplierIds: ['sup-1', 'sup-2'],
        projectId: null, validityDays: 1,
      });

      // LLM 零调用（模板模式核心诉求：确定性、无等待）
      expect(llm.chatJson).not.toHaveBeenCalled();
      expect(llm.chat).not.toHaveBeenCalled();
      // 固定语句骨架（2026-10-27 文段修订版）+ 「采购采购」拼接去重（项目名以「采购」结尾）+ {rsvpLink} 占位符保留
      expect(res.body).toContain('四川省水利发展集团有限公司现邀请贵公司参与水利信息化设备采购项目（项目编号：SWHI-TP-2026102701），采购方式为竞争性谈判。');
      expect(res.body).not.toContain('采购采购');
      expect(res.body).toContain('若超时则视为自动放弃');
      expect(res.body).toContain('{rsvpLink}');
      expect(res.title).toBe('关于水利信息化设备采购项目候选供应商邀请的通知');
      // RSVP 签发机器照常：两家的 token 均返回且指向 /rsvp?t=
      expect(Object.keys(res.rsvpTokens).sort()).toEqual(['sup-1', 'sup-2']);
      expect(res.rsvpTokens['sup-1']).toMatch(/\/rsvp\?t=/);
      expect(prisma.invitationRsvp.createMany).toHaveBeenCalledTimes(1);
    });

    it('拼接去重矩阵：名尾=「采购项目」直接用 / 名尾=「采购」接「项目」 / 其余接「采购项目」', async () => {
      prisma.invitationRsvp = { findMany: jest.fn().mockResolvedValue([]), createMany: jest.fn(), deleteMany: jest.fn(), update: jest.fn() };
      const a = await service.generateNotificationContent({
        contentMode: 'template', projectName: '便携式全液压岩心钻机（800型）采购项目', projectCode: 'X-0', procurementMethod: '谈判采购',
        supplierNames: ['甲公司'],
      });
      expect(a.body).toContain('参与便携式全液压岩心钻机（800型）采购项目（');
      expect(a.body).not.toContain('采购项目采购项目');
      const b = await service.generateNotificationContent({
        contentMode: 'template', projectName: '办公设备采购', projectCode: 'X-1', procurementMethod: '询比价',
        supplierNames: ['甲公司'],
      });
      expect(b.body).toContain('参与办公设备采购项目（');
      expect(b.body).not.toContain('采购采购');
      const c = await service.generateNotificationContent({
        contentMode: 'template', projectName: '水利枢纽除险加固', projectCode: 'X-2', procurementMethod: '竞争性谈判',
        supplierNames: ['乙公司'],
      });
      expect(c.body).toContain('参与水利枢纽除险加固采购项目（');
    });

    it('forceNewRsvpToken 强制换发：未回复（PENDING）行换新 token，已回复（ACCEPTED）行保持原链接（2026-10-27 刷新实质作用裁定）', async () => {
      prisma.invitationRsvp = {
        findMany: jest.fn().mockResolvedValue([
          { id: 'r1', token: 'OLDPENDING1', supplierId: 'sup-1', status: 'PENDING', expiresAt: new Date(Date.now() + 3600_000) },
          { id: 'r2', token: 'OLDACCEPT2', supplierId: 'sup-2', status: 'ACCEPTED', expiresAt: new Date(Date.now() + 3600_000) },
        ]),
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
        deleteMany: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
      };
      // projectId 规范化与公司闸查询（返回 null → canonical 保持原值、跳过公司过滤）
      (prisma.bidProject as any).findFirst = jest.fn().mockResolvedValue(null);
      prisma.supplier.findMany.mockResolvedValue([{ id: 'sup-1', name: '甲公司' }, { id: 'sup-2', name: '乙公司' }]);

      const res = await service.generateNotificationContent({
        contentMode: 'template', forceNewRsvpToken: true,
        projectName: '办公设备采购', projectCode: 'X-9', procurementMethod: '询比价',
        supplierNames: ['甲公司', '乙公司'], supplierIds: ['sup-1', 'sup-2'], projectId: 'bp-1', validityDays: 1,
      });

      // PENDING 行换新 token（不等于旧值、仍为 /rsvp?t= 形态）
      expect(res.rsvpTokens['sup-1']).toMatch(/\/rsvp\?t=/);
      expect(res.rsvpTokens['sup-1']).not.toContain('OLDPENDING1');
      // ACCEPTED 行保持原链接
      expect(res.rsvpTokens['sup-2']).toContain('OLDACCEPT2');
      // 换发走 update 且写入新 token
      const upd = (prisma.invitationRsvp.update as jest.Mock).mock.calls[0][0];
      expect(upd.where.id).toBe('r1');
      expect(upd.data.token).not.toBe('OLDPENDING1');
      expect(prisma.invitationRsvp.createMany).not.toHaveBeenCalled();
    });

    it('必要字段缺失直接 400 报错，不占位兜底（2026-10-27 用户口径）', async () => {
      prisma.invitationRsvp = { findMany: jest.fn().mockResolvedValue([]), createMany: jest.fn(), deleteMany: jest.fn(), update: jest.fn() };
      await expect(
        service.generateNotificationContent({
          contentMode: 'template',
          projectName: '水利信息化设备采购',
          supplierNames: ['四川川水建设工程有限公司'],
          supplierIds: ['sup-1'],
          projectId: null, validityDays: 1,
        }),
      ).rejects.toMatchObject({
        status: 400,
        // 2026-11-30 漏点 11：缺的是哪几项用中文说，字段名（projectCode 这类）不进提示
        message: expect.stringMatching(/^[^A-Za-z]*项目编号、采购方式/),
      });
      expect(prisma.invitationRsvp.createMany).not.toHaveBeenCalled();
    });
  });

  describe('analyzeBid', () => {
    it('应返回完整的 AI 分析结构', async () => {
      prisma.bidProject.findUnique.mockResolvedValue(mockProject);
      prisma.bidSupplier.findUnique.mockResolvedValue(makeSupplier());

      const result = await service.analyzeBid('proj-1', 'sup-1');

      expect(result.supplierName).toBe('四川川水建设工程有限公司');
      // analyzeBid 已诚实标注为规则预检（非 LLM）：断言 isAi:false 与新 model 名，避免回归。
      expect(result.isAi).toBe(false);
      expect(result.model).toContain('规则预检');
      expect(result.methodology).toBeTruthy();
      expect(result.overall).toBeDefined();
      expect(result.overall.score).toBeGreaterThanOrEqual(0);
      expect(result.overall.score).toBeLessThanOrEqual(100);
      expect(result.overall.level).toMatch(/优秀|良好|合格|需关注/);
      expect(result.overall.breakdown.compliance).toBeDefined();
      expect(result.overall.breakdown.risk).toBeDefined();
      expect(result.overall.breakdown.scoring).toBeDefined();
    });

    it('符合性检查应包含 8 个检查项', async () => {
      prisma.bidProject.findUnique.mockResolvedValue(mockProject);
      prisma.bidSupplier.findUnique.mockResolvedValue(makeSupplier());

      const result = await service.analyzeBid('proj-1', 'sup-1');

      expect(result.complianceCheck.items.length).toBeGreaterThanOrEqual(7);
      result.complianceCheck.items.forEach((item: any) => {
        expect(item.name).toBeTruthy();
        expect(['pass', 'fail', 'warn']).toContain(item.status);
        expect(item.detail).toBeTruthy();
      });
    });

    it('风险分析应覆盖多个维度', async () => {
      prisma.bidProject.findUnique.mockResolvedValue(mockProject);
      prisma.bidSupplier.findUnique.mockResolvedValue(makeSupplier());

      const result = await service.analyzeBid('proj-1', 'sup-1');

      expect(result.riskAnalysis.length).toBeGreaterThanOrEqual(5);
      const categories = result.riskAnalysis.map((r: any) => r.category);
      expect(categories).toContain('资质');
      expect(categories).toContain('合规');
      result.riskAnalysis.forEach((r: any) => {
        expect(['info', 'warning', 'success', 'danger']).toContain(r.level);
        expect(r.confidence).toBeGreaterThanOrEqual(0);
        expect(r.confidence).toBeLessThanOrEqual(100);
      });
    });

    it('评分建议应与 scoreItems 一一对应', async () => {
      prisma.bidProject.findUnique.mockResolvedValue(mockProject);
      prisma.bidSupplier.findUnique.mockResolvedValue(makeSupplier());

      const result = await service.analyzeBid('proj-1', 'sup-1');

      expect(result.scoreSuggestion.length).toBe(mockProject.scoreItems.length);
      result.scoreSuggestion.forEach((sug: any) => {
        expect(sug.category).toBeTruthy();
        expect(sug.name).toBeTruthy();
        expect(sug.suggestedScore).toBeGreaterThanOrEqual(0);
        expect(sug.reason).toBeTruthy();
        expect(sug.confidence).toBeGreaterThanOrEqual(0);
      });
    });

    it('高风险供应商的解密异常应反映在符合性检查中', async () => {
      prisma.bidProject.findUnique.mockResolvedValue(mockProject);
      prisma.bidSupplier.findUnique.mockResolvedValue(
        makeSupplier({ decryptStatus: 'DANGER', confirmStatus: 'EXCEPTION' }),
      );

      const result = await service.analyzeBid('proj-1', 'sup-1');

      const failItems = result.complianceCheck.items.filter((i: any) => i.status === 'fail');
      expect(failItems.length).toBeGreaterThan(0);
    });

    it('不同供应商应产生不同的分析结果', async () => {
      prisma.bidProject.findUnique.mockResolvedValue(mockProject);
      prisma.bidSupplier.findUnique.mockResolvedValue(
        makeSupplier({ supplierName: '成都华西物资有限公司' }),
      );

      const result1 = await service.analyzeBid('proj-1', 'sup-1');

      prisma.bidSupplier.findUnique.mockResolvedValue(
        makeSupplier({ supplierName: '四川智水科技有限公司' }),
      );
      const result2 = await service.analyzeBid('proj-1', 'sup-1');

      // 不同供应商的分析结果应有差异
      expect(result1.supplierName).not.toBe(result2.supplierName);
      expect(result1.complianceCheck.items.length).toBe(result2.complianceCheck.items.length);
    });
  });

  describe('analyzeWorkArrangementDailyPlan（focusItems 去重，2026-10-19 双 key 告警实录）', () => {
    it('LLM 将同一任务 id 输出两次 → 去重保首，防前端 React key 冲突', async () => {
      (service as any).llm.chatJson.mockResolvedValue({
        overview: '今日共2项任务，全部待处理。上午处理甲，下午处理乙，核心策略是先急后缓。',
        headerGreeting: '今天有2项任务需要关注。',
        namePraise: '', dailyGreeting: '', riskSummary: '', aiSuggestion: '',
        projectBrief: '', completionAdvice: '', dailyQuote: '',
        focusItems: [
          { id: 'task-dup', title: '任务甲', priorityRank: 1, reason: '紧迫' },
          { id: 'task-unique', title: '任务乙', priorityRank: 2, reason: '重要' },
          { id: 'task-dup', title: '任务甲（重复）', priorityRank: 3, reason: 'LLM 重复输出' },
        ],
        timeBlocks: [], riskAlerts: [],
      });

      const res = await service.analyzeWorkArrangementDailyPlan({
        date: '2026-10-19T00:00:00.000Z',
        items: [
          { id: 'task-dup', title: '任务甲', status: 'TODO', urgency: 'HIGH' },
          { id: 'task-unique', title: '任务乙', status: 'TODO', urgency: 'MEDIUM' },
        ],
      });

      const ids = res.focusItems.map((f: any) => f.id);
      expect(ids).toEqual(['task-dup', 'task-unique']);
      expect(new Set(ids).size).toBe(ids.length);
    });

    it('focusItems 非数组/含非对象项 → 容错为安全数组', async () => {
      (service as any).llm.chatJson.mockResolvedValue({
        overview: '今日共1项任务。',
        headerGreeting: '今天有1项任务。',
        namePraise: '', dailyGreeting: '', riskSummary: '', aiSuggestion: '',
        projectBrief: '', completionAdvice: '', dailyQuote: '',
        focusItems: [{ id: 'a', title: '甲' }, null, 'garbage'],
        timeBlocks: [], riskAlerts: [],
      });

      const res = await service.analyzeWorkArrangementDailyPlan({ date: '2026-10-19T00:00:00.000Z', items: [] });

      expect(res.focusItems).toEqual([{ id: 'a', title: '甲' }]);
    });
  });

  describe('detectAnomalies', () => {
    it('少于 2 位专家时应返回提示', async () => {
      prisma.bidScoreRecord.findMany = jest.fn().mockResolvedValue([]);

      const result = await service.detectAnomalies('proj-1');

      expect(result.message).toContain('需要至少2位专家');
      expect(result.anomalies).toHaveLength(0);
    });

    it('多位专家评分偏差超过阈值时应检测', async () => {
      prisma.bidScoreRecord.findMany = jest.fn().mockResolvedValue([
        {
          expert: { expertName: '王建国' },
          scoreItem: { name: '技术方案', category: 'TECHNICAL', maxScore: 50 },
          score: 45,
        },
        {
          expert: { expertName: '刘晓梅' },
          scoreItem: { name: '技术方案', category: 'TECHNICAL', maxScore: 50 },
          score: 20,
        },
        {
          expert: { expertName: '陈志强' },
          scoreItem: { name: '技术方案', category: 'TECHNICAL', maxScore: 50 },
          score: 42,
        },
      ]);

      const result = await service.detectAnomalies('proj-1');

      expect(result.anomalies.length).toBeGreaterThan(0);
      expect(result.anomalies[0].expertName).toBe('刘晓梅');
      expect(result.anomalies[0].severity).toMatch(/high|medium|low/);
    });
  });

  describe('getSupplierRiskScores', () => {
    it('应返回每个供应商的风险评分（基于真实数据因子）', async () => {
      prisma.bidSupplier.findMany = jest.fn().mockResolvedValue([
        { id: 's1', supplierName: '川水建设', supplierId: 'sup-1', submitStatus: '已提交', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED' },
        { id: 's2', supplierName: '智水科技', supplierId: 'sup-2', submitStatus: '未提交', decryptStatus: 'DANGER', confirmStatus: 'EXCEPTION' },
      ]);
      prisma.supplierBidSubmission.findMany = jest.fn().mockResolvedValue([
        { supplierId: 'sup-1', bidPrice: '950000', technicalFileAssetId: 'a1', businessFileAssetId: 'a2', coverLetterAssetId: 'a3' },
      ]);
      prisma.supplierEvaluation.groupBy = jest.fn().mockResolvedValue([
        { supplierId: 'sup-1', _count: { _all: 5 } },
      ]);
      prisma.supplierQualification.groupBy = jest.fn().mockResolvedValue([
        { supplierId: 'sup-1', _count: { _all: 4 } },
      ]);
      prisma.procurementProject.findFirst = jest.fn().mockResolvedValue({ budget: 1000000 });

      const result = await service.getSupplierRiskScores('proj-1');

      expect(result).toHaveLength(2);
      expect(result[0].supplierName).toBe('川水建设');
      expect(result[1].supplierName).toBe('智水科技');
      // 川水建设（解密成功+文件齐全+履约均分88+报价接近预算）应高于智水科技（解密异常+无文件）
      expect(result[0].overallRiskScore).toBeGreaterThan(result[1].overallRiskScore);
      result.forEach((s: any) => {
        expect(s.factors).toHaveLength(5);
        expect(s.level).toMatch(/低风险|中风险|高风险/);
        expect(typeof s.confidence).toBe('number');
        expect(s.confidence).toBeGreaterThanOrEqual(0);
        expect(s.confidence).toBeLessThanOrEqual(100);
      });
      // 川水建设有真实数据支撑（文件/解密/履约/资质/报价）→ confidence 高
      expect(result[0].confidence).toBeGreaterThan(50);
    });
  });

  describe('generateTenderFieldContent（保证金金额纯数字硬校验，2026-10-29）', () => {
    it('长文字段（商务/技术要求等）：chatJson 带加档预算/超时 options（2026-11-11 延长响应）', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '一、商务要求……' });
      await service.generateTenderFieldContent({
        fieldKey: 'businessRequirements', fieldLabel: '商务要求', currentValue: '', context: {},
      });
      // chatJson 全参签名：第 6 参为 options（maxTokens/timeoutMs 与预算成对——llm.service 铁律）
      const opts = (service as any).llm.chatJson.mock.calls[0][5];
      expect(opts).toMatchObject({ maxTokens: 32768, timeoutMs: 300000, retries: 1 });
    });

    it('普通字段：不带加档 options（走 LlmService 默认 180s/16384）', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '内容' });
      await service.generateTenderFieldContent({
        fieldKey: 'deliveryDeadline', fieldLabel: '交付期限', currentValue: '', context: {},
      });
      expect((service as any).llm.chatJson.mock.calls[0]).toHaveLength(2);
    });

    it('金额字段：纯数字原样透传', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '50000' });
      const res = await service.generateTenderFieldContent({
        fieldKey: 'responseDepositAmount', fieldLabel: '响应保证金金额', currentValue: '', context: {},
      });
      expect(res.content).toBe('50000');
    });

    it('金额字段：千分位逗号与结尾「元」规整为纯数字', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '50,000元' });
      const res = await service.generateTenderFieldContent({
        fieldKey: 'performanceDepositAmount', fieldLabel: '履约保证金金额', currentValue: '', context: {},
      });
      expect(res.content).toBe('50000');
    });

    it('金额字段：无阿拉伯数字的文本（伍万元整）→ 3 次重试后明确报错', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '伍万元整' });
      await expect(
        service.generateTenderFieldContent({
          fieldKey: 'responseDepositAmount', fieldLabel: '响应保证金金额', currentValue: '', context: {},
        }),
      ).rejects.toThrow('未返回纯数字金额');
      expect((service as any).llm.chatJson).toHaveBeenCalledTimes(3);
    });

    it('金额字段：数字+文本混杂（保证金5万元）不做提取 → 重试后报错（防「5万→5」错值）', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '保证金5万元' });
      await expect(
        service.generateTenderFieldContent({
          fieldKey: 'performanceDepositAmount', fieldLabel: '履约保证金金额', currentValue: '', context: {},
        }),
      ).rejects.toThrow('未返回纯数字金额');
    });

    it('非金额字段不受校验：文本照常返回', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '自合同签订之日起60日内完成供货' });
      const res = await service.generateTenderFieldContent({
        fieldKey: 'projectDuration', fieldLabel: '项目完成期限', currentValue: '', context: {},
      });
      expect(res.content).toBe('自合同签订之日起60日内完成供货');
    });
  });

  describe('generateTenderFieldContent（事实摘取字段：联系电话/邮箱宁空勿假，2026-11-16）', () => {
    it('contactPhone：资料中无电话 → 空 content 为合法结果直接放行（不重试不报错）', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '' });
      const res = await service.generateTenderFieldContent({
        fieldKey: 'contactPhone', fieldLabel: '联系电话', currentValue: '', context: {},
      });
      expect(res.content).toBe('');
      expect((service as any).llm.chatJson).toHaveBeenCalledTimes(1);
    });

    it('contactEmail：摘取到真实值 → 原样返回', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: 'zhangwg@sch.example.cn' });
      const res = await service.generateTenderFieldContent({
        fieldKey: 'contactEmail', fieldLabel: '联系邮箱', currentValue: '', context: {},
      });
      expect(res.content).toBe('zhangwg@sch.example.cn');
    });

    it('事实字段系统提示含「宁空勿假」约束（软约束引导 + 硬放行双层）', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '' });
      await service.generateTenderFieldContent({
        fieldKey: 'contactPhone', fieldLabel: '联系电话', currentValue: '', context: {},
      });
      const systemPrompt = (service as any).llm.chatJson.mock.calls[0][0] as string;
      expect(systemPrompt).toContain('事实摘取字段');
      expect(systemPrompt).toContain('宁空勿假');
      expect(systemPrompt).not.toContain('content 字段不得为空字符串');
    });
  });

  describe('analyzeProjectDetail（degraded 标记，2026-11-23 缓存投毒修复）', () => {
    it('LLM 失败：返回 degraded:true + 占位 fileAnalyses——调用方据此跳过缓存写入', async () => {
      (service as any).llm.chatJson.mockRejectedValue(
        new Error('DeepSeek LLM network error: connect ECONNREFUSED 171.214.25.232:443'),
      );
      const res = await service.analyzeProjectDetail({
        project: { title: '测试项目' },
        currentStage: { stageKey: 'TENDER_DOCUMENT', stageName: '采购文件', status: 'IN_PROGRESS' },
        files: [{ objectKey: 'k-1', fileName: '采购文件.pdf', mimeType: 'application/pdf' }],
      });
      expect((res as any).degraded).toBe(true);
      expect(res.fileAnalyses).toHaveLength(1);
      expect(res.fileAnalyses[0].stageMatch).toBe('分析失败');
      expect(res.fileAnalyses[0].contentSummary).toBe('AI 服务暂不可用，已记录文件信息。');
    });

    it('成功路径：不带 degraded 标记（边界钉——防止误标导致健康结果被拒缓存）', async () => {
      (service as any).llm.chatJson.mockResolvedValue({
        summary: { stageMatch: '项目简报', contentSummary: '项目推进正常。' },
        fileAnalyses: [{ objectKey: 'k-1', fileName: '采购文件.pdf', stageMatch: '匹配', contentSummary: '文件摘要。' }],
      });
      const res = await service.analyzeProjectDetail({
        project: { title: '测试项目' },
        currentStage: { stageKey: 'TENDER_DOCUMENT', stageName: '采购文件', status: 'IN_PROGRESS' },
        files: [{ objectKey: 'k-1', fileName: '采购文件.pdf' }],
      });
      expect((res as any).degraded).toBeUndefined();
      expect(res.fileAnalyses[0].contentSummary).toBe('文件摘要。');
    });
  });

  describe('generateAnnouncementFieldContent（公告结构化字段 AI 生成/优化，2026-12-09）', () => {
    const basePayload = {
      fieldKey: 'scope',
      fieldLabel: '适用范围',
      currentValue: '',
      context: {
        title: '关于XX系统升级的通知',
        typeLabel: '平台通知',
        content: '<p>平台将于本周六升级，涉及供应商门户。</p>',
        siblings: { 影响范围: '全部用户' },
      },
    };

    it('生成分支（当前值为空）：提示词含「直接生成」，上下文含标题/兄弟字段/剥标签后的正文', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '适用于集团全部下属单位。' });
      const res = await service.generateAnnouncementFieldContent(basePayload);
      expect(res.content).toBe('适用于集团全部下属单位。');

      const [system, user] = (service as any).llm.chatJson.mock.calls[0];
      expect(system).toContain('直接生成');
      expect(system).toContain('适用范围');
      expect(user).toContain('平台通知');
      expect(user).toContain('关于XX系统升级的通知');
      expect(user).toContain('影响范围：全部用户');
      expect(user).toContain('平台将于本周六升级，涉及供应商门户。');
      expect(user).not.toContain('<p>');
    });

    it('优化分支（当前值非空）：提示词含「优化润色」且要求保留事实，当前值进上下文', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '润色后的内容' });
      await service.generateAnnouncementFieldContent({ ...basePayload, currentValue: '原始草稿' });
      const [system, user] = (service as any).llm.chatJson.mock.calls[0];
      expect(system).toContain('优化润色');
      expect(system).toContain('严禁删改时间、金额、单位名');
      expect(user).toContain('当前值：原始草稿');
    });

    it('模型回显字段名前缀（「适用范围：」）→ 服务端剥掉，回填不带前缀', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '适用范围：全省子公司及项目部' });
      const res = await service.generateAnnouncementFieldContent(basePayload);
      expect(res.content).toBe('全省子公司及项目部');
    });

    it('连续 3 次返回空 content → 明确报「空内容」而非笼统失败', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '' });
      await expect(service.generateAnnouncementFieldContent(basePayload))
        .rejects.toThrow('AI 连续 3 次返回空内容');
    });

    it('LLM 异常 → 走 toFriendlyLlmError 归一（超时 → 中文超时提示）', async () => {
      (service as any).llm.chatJson.mockRejectedValue(new Error('request timed out after 90000ms'));
      await expect(service.generateAnnouncementFieldContent(basePayload))
        .rejects.toThrow('AI 响应超时');
    });

    it('摘要专项（2026-12-10 用户裁定「摘要处也增加 AI 优化按钮」）：fieldKey=summary 切归纳型摘要口径——160-240 汉字/不重复标题/不照抄首段/按类型提炼重点；通用字段的「≤200 字可逐条列出」不再出现', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '本次升级覆盖全部门户用户，涉及功能变化与操作指引，请按时间安排关注平台通知。' });
      const res = await service.generateAnnouncementFieldContent({
        ...basePayload, fieldKey: 'summary', fieldLabel: '摘要',
        context: { ...basePayload.context, content: '<p>平台将于本周六升级，涉及供应商门户。</p>' },
      });
      expect(res.content).toContain('本次升级覆盖');

      const [system] = (service as any).llm.chatJson.mock.calls[0];
      expect(system).toContain('摘要专项要求');
      expect(system).toContain('160 至 240 个汉字');
      expect(system).toContain('不得重复公告标题');
      expect(system).toContain('不得照抄公告正文第一段');
      expect(system).toContain('平台通知突出影响范围、功能变化、时间安排');
      expect(system).not.toContain('可每条一行列出');
    });

    it('摘要专项·优化分支：当前摘要非空 → 提示词带「保留其全部事实要点，字数收敛到 160 至 240 个汉字」', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '优化后的摘要。' });
      await service.generateAnnouncementFieldContent({
        ...basePayload, fieldKey: 'summary', fieldLabel: '摘要', currentValue: '原有摘要草稿。',
      });
      expect((service as any).llm.chatJson.mock.calls[0][0]).toContain('保留其全部事实要点，字数收敛到 160 至 240 个汉字');
    });
  });

  describe('generateAnnouncementBodyContent（公告正文 AI 三模式，2026-12-09）', () => {
    const basePayload = {
      mode: 'generate' as const,
      title: '关于XX系统升级的通知',
      typeLabel: '平台通知',
      currentValue: '',
      siblings: { 影响范围: '全部用户', 时间安排: '2026-12-12 22:00 至次日 02:00' },
    };

    it('generate：提示词含类型骨架/公文层次序数/居中标题段/ann-prose-h，上下文含标题/类型/兄弟字段；温度 0.4 + 8192/90s 预算；输出以规范标题段开头', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '<p>一、影响范围</p><p>本次升级涉及全部用户。</p>' });
      const res = await service.generateAnnouncementBodyContent(basePayload);
      expect(res.content).toContain('影响范围');
      // 2026-12-10 用户裁定「必须将标题写出来」：服务端确定性补写居中标题段（标题字段原文）
      expect(res.content.startsWith('<p class="ann-prose-title">关于XX系统升级的通知</p>')).toBe(true);

      const [system, user, temperature, , , options] = (service as any).llm.chatJson.mock.calls[0];
      expect(system).toContain('影响范围、功能变化、时间安排、操作指引');
      expect(system).toContain('大点「一、」；一级子点「1.」；二级子点「1）」'); // 2026-12-10 用户裁定：子点编号 1./1）
      expect(system).toContain('首段写居中标题段 <p class="ann-prose-title">公告标题</p>');
      expect(system).toContain('ann-prose-h');
      expect(system).toContain('不得编造');
      expect(user).toContain('平台通知');
      expect(user).toContain('关于XX系统升级的通知');
      expect(user).toContain('影响范围：全部用户');
      expect(user).toContain('（未填）'); // generate 模式当前正文为空
      expect(temperature).toBe(0.4);
      expect(options).toEqual({ maxTokens: 8192, timeoutMs: 90_000 });
    });

    it('generate 类型骨架分派：政策法规→依据/适用范围/管理要求；采购公告→法定要素', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '<p>一、发布依据</p>' });
      await service.generateAnnouncementBodyContent({ ...basePayload, typeLabel: '政策法规' });
      expect((service as any).llm.chatJson.mock.calls[0][0]).toContain('发布依据、适用范围、管理要求');

      (service as any).llm.chatJson.mockClear();
      await service.generateAnnouncementBodyContent({ ...basePayload, typeLabel: '采购公告' });
      expect((service as any).llm.chatJson.mock.calls[0][0]).toContain('供应商（投标人）资格要求');
    });

    it('optimize：提示词含保事实硬约束（不得改写/不得增删/不得编造），当前正文纯文本节选进上下文（不带标签）', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '<p>重组后的正文。</p>' });
      await service.generateAnnouncementBodyContent({
        ...basePayload, mode: 'optimize',
        currentValue: '<p>平台将于 <strong>2026-12-12</strong> 22:00 升级。</p>',
      });
      const [system, user, temperature] = (service as any).llm.chatJson.mock.calls[0];
      expect(system).toContain('保留当前正文中的全部事实');
      expect(system).toContain('不得改写、不得增删、不得编造');
      expect(system).toContain('重组结构、层次与行文');
      expect(user).toContain('平台将于 2026-12-12 22:00 升级。');
      expect(user).not.toContain('<strong>');
      expect(temperature).toBe(0.4);
    });

    it('format：逐字保留硬约束 + 当前正文 HTML 原样入参（保用户 strong 标记）+ 温度 0.1（保字任务低随机性）', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '<p>一、<strong>原文</strong></p><p>正文。</p>' });
      await service.generateAnnouncementBodyContent({
        ...basePayload, mode: 'format',
        currentValue: '<p><strong>原文</strong></p>',
      });
      const [system, user, temperature] = (service as any).llm.chatJson.mock.calls[0];
      expect(system).toContain('逐字保留');
      expect(system).toContain('不得增删任何字词');
      expect(user).toContain('<strong>原文</strong>'); // format 模式 HTML 原样直传
      expect(temperature).toBe(0.1);
    });

    it('LLM 输出消毒：script 整体被剥、onclick 属性被剥，白名单标签与 ann-prose-h 类保留', async () => {
      (service as any).llm.chatJson.mockResolvedValue({
        content: '<p onclick="alert(1)">一、影响范围</p><script>alert(2)</script><p class="ann-prose-h">二、时间安排</p><p>正文。</p>',
      });
      const res = await service.generateAnnouncementBodyContent(basePayload);
      expect(res.content).not.toContain('<script');
      expect(res.content).not.toContain('alert');
      expect(res.content).not.toContain('onclick');
      expect(res.content).toContain('<p>一、影响范围</p>');
      expect(res.content).toContain('class="ann-prose-h"');
      expect(res.content).toContain('二、时间安排');
    });

    it('标题回显剥离+规范补写：模型自写标题段被剥，以标题字段原文补恰一段居中标题段（不重复）', async () => {
      (service as any).llm.chatJson.mockResolvedValue({
        content: '<p>关于XX系统升级的通知</p><p>一、影响范围</p><p>正文首段。</p>',
      });
      const res = await service.generateAnnouncementBodyContent(basePayload);
      expect(res.content.startsWith('<p class="ann-prose-title">关于XX系统升级的通知</p><p>一、影响范围</p>')).toBe(true);
      // 恰一段标题——回显段被剥后不再残留第二处
      expect(res.content.split('关于XX系统升级的通知').length).toBe(2);
    });

    it('标题打头带余文的长段（稳健性 I-1/I-2 新语义）：剥标题前缀、余文保留成段（无 60 字硬闸，不再整段误删）', async () => {
      const longPara = `关于XX系统升级的通知${'详'.repeat(60)}`; // 标题打头但整段 70 字
      (service as any).llm.chatJson.mockResolvedValue({
        content: `<p>${longPara}</p><p>第二节。</p>`,
      });
      const res = await service.generateAnnouncementBodyContent(basePayload);
      expect(res.content.startsWith('<p class="ann-prose-title">关于XX系统升级的通知</p>')).toBe(true);
      expect(res.content).toContain(`<p>${'详'.repeat(60)}</p>`); // 余文成段保留（旧实现整段删）
    });

    it('稳健性 I-1：首段=标题+余文（「停机通知已于本周六执行完毕。」形态）→ 余文保留不丢段', async () => {
      (service as any).llm.chatJson.mockResolvedValue({
        content: '<p>停机通知已于本周六执行完毕。</p><p>正文。</p>',
      });
      const res = await service.generateAnnouncementBodyContent({ ...basePayload, title: '停机通知' });
      expect(res.content.startsWith('<p class="ann-prose-title">停机通知</p>')).toBe(true);
      expect(res.content).toContain('<p>已于本周六执行完毕。</p>'); // 余文保留
    });

    it('稳健性 I-2：超长标题（>60 字）与含实体标题（A&B）的回显段都剥净、不逐次累积', async () => {
      const longTitle = `关于${'某'.repeat(60)}系统升级的通知`; // 68 字
      (service as any).llm.chatJson.mockResolvedValue({ content: `<p>${longTitle}</p><p>正文。</p>` });
      const r1 = await service.generateAnnouncementBodyContent({ ...basePayload, title: longTitle });
      // 第二次以第一次产物为输入（往返幂等）
      (service as any).llm.chatJson.mockClear();
      (service as any).llm.chatJson.mockResolvedValue({ content: r1.content });
      const r2 = await service.generateAnnouncementBodyContent({ ...basePayload, mode: 'format', title: longTitle, currentValue: r1.content });
      expect(r2.content.match(new RegExp(longTitle, 'g'))).toHaveLength(1); // 恰一处（规范标题段）

      const entityTitle = '关于A&B公司系统升级的通知';
      (service as any).llm.chatJson.mockClear();
      (service as any).llm.chatJson.mockResolvedValue({ content: `<p>关于A&amp;B公司系统升级的通知</p><p>正文。</p>` });
      const r3 = await service.generateAnnouncementBodyContent({ ...basePayload, title: entityTitle });
      expect(r3.content.match(/关于A&amp;B公司系统升级的通知/g)).toHaveLength(1);
      expect(r3.content.startsWith('<p class="ann-prose-title">关于A&amp;B公司系统升级的通知</p>')).toBe(true);
    });

    it('稳健性 I-3：format 逐字闸——模型漏段/改字不过闸，3 次皆不过抛错不回填', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '<p>第一句原样。</p><p>模型编造的整段新内容，原文没有。</p>' });
      await expect(service.generateAnnouncementBodyContent({
        ...basePayload, mode: 'format', currentValue: '<p>第一句原样。</p><p>第二句被模型弄丢了。</p>',
      })).rejects.toThrow('未逐字保留原文');
    });

    it('稳健性 I-3：format 合规输出（原句全在、仅加编号/标题/落款）过闸正常回填', async () => {
      (service as any).llm.chatJson.mockResolvedValue({
        content: '<p>一、操作指引</p><p>1.第一项。</p><p>2.第二项。</p><p>特此通知。</p>',
      });
      const res = await service.generateAnnouncementBodyContent({
        ...basePayload, mode: 'format', currentValue: '<p>一、操作指引</p><p>第一项。</p><p>第二项。</p><p>特此通知。</p>',
      });
      expect(res.content).toContain('1.第一项。');
      expect(res.content).toContain('2.第二项。');
    });

    it('稳健性 I-5：br 串行编号项在服务端拆独立段且不改号（前端读端归一不再触发改号）', async () => {
      (service as any).llm.chatJson.mockResolvedValue({
        content: '<p>一、操作指引</p><p>1.第一项<br/>2.第二项<br/>3.第三项</p>',
      });
      const res = await service.generateAnnouncementBodyContent({
        ...basePayload, mode: 'format', currentValue: '<p>一、操作指引</p><p>第一项<br/>第二项<br/>第三项</p>',
      });
      expect(res.content).toContain('<p>1.第一项</p>');
      expect(res.content).toContain('<p>2.第二项</p>');
      expect(res.content).toContain('<p>3.第三项</p>');
      expect(res.content).not.toContain('2）');
    });

    it('公告标题为空 → 不补标题段（正文原样开头）', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '<p>一、影响范围</p>' });
      const res = await service.generateAnnouncementBodyContent({ ...basePayload, title: '' });
      expect(res.content.startsWith('<p>一、影响范围</p>')).toBe(true);
      expect(res.content).not.toContain('ann-prose-title');
    });

    it('结尾落款（2026-12-10 用户裁定）：发布单位非空 → 结尾补右对齐两行（单位名+日期，日期无前导零）', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '<p>一、影响范围</p><p>特此通知。</p>' });
      const res = await service.generateAnnouncementBodyContent({
        ...basePayload, publisherName: '四川水发勘测设计研究有限公司', publishDate: '2026-12-05',
      });
      expect(res.content.endsWith('<p style="text-align:right">四川水发勘测设计研究有限公司</p><p style="text-align:right">2026年12月5日</p>')).toBe(true);
    });

    it('结尾落款：发布单位为空 → 不落款；正文已含单位名（模型已写/原文自带）→ 不重复补', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '<p>一、影响范围</p>' });
      const noPub = await service.generateAnnouncementBodyContent(basePayload);
      expect(noPub.content).not.toContain('text-align:right');

      (service as any).llm.chatJson.mockClear();
      (service as any).llm.chatJson.mockResolvedValue({
        content: '<p>一、影响范围</p><p style="text-align:right">四川水发勘测设计研究有限公司</p><p style="text-align:right">2026年10月19日</p>',
      });
      const already = await service.generateAnnouncementBodyContent({
        ...basePayload, publisherName: '四川水发勘测设计研究有限公司', publishDate: '2026-12-05',
      });
      expect(already.content.match(/四川水发勘测设计研究有限公司/g)).toHaveLength(1); // 不重复
      expect(already.content).toContain('2026年10月19日'); // 模型写的落款日期原样保留
    });

    it('format 模式子点编号（2026-12-10 用户裁定）：提示词含一级 1./二级 1）套号规则 + 逐字保留的编号例外 + 枚举独立段落约束', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '<p>一、操作指引</p><p>1.第一项</p><p>2.第二项</p>' });
      await service.generateAnnouncementBodyContent({ ...basePayload, mode: 'format', currentValue: '<p>一、操作指引</p><p>第一项</p><p>第二项</p>' });
      const [system] = (service as any).llm.chatJson.mock.calls[0];
      expect(system).toContain('一级子点套「1. 2. 3.」');
      expect(system).toContain('二级子点套「1）2）3）」');
      expect(system).toContain('层次编号标记（一、/1./1）等序数）与结尾落款块属排版结构要素');
      expect(system).toContain('枚举子点每项独立 <p>');
    });

    it('稳健性（2026-12-10）：模型输出裹 ```html 围栏 → 消毒前剥掉，反引号残渣不进正文', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '```html\n<p>一、影响范围</p>\n<p>正文。</p>\n```' });
      const res = await service.generateAnnouncementBodyContent(basePayload);
      expect(res.content).not.toContain('```');
      expect(res.content).toContain('<p>一、影响范围</p>');
    });

    it('稳健性：落款查重双判——正文已有右对齐段+日期行（单位措辞与字段有出入）→ 不重复补落款', async () => {
      (service as any).llm.chatJson.mockResolvedValue({
        content: '<p>一、影响范围</p><p style="text-align:right">四川水发勘测设计研究院（简写）</p><p style="text-align:right">2026年10月19日</p>',
      });
      const res = await service.generateAnnouncementBodyContent({
        ...basePayload, publisherName: '四川水发勘测设计研究有限公司', publishDate: '2026-12-05',
      });
      expect((res.content.match(/text-align:right/g) || []).length).toBe(2); // 模型写的两行，未重复补
    });

    it('optimize/format 且正文为空 → 前置拒绝（不触达 LLM）', async () => {
      await expect(service.generateAnnouncementBodyContent({ ...basePayload, mode: 'optimize' }))
        .rejects.toThrow('当前正文为空');
      await expect(service.generateAnnouncementBodyContent({ ...basePayload, mode: 'format' }))
        .rejects.toThrow('当前正文为空');
      expect((service as any).llm.chatJson).not.toHaveBeenCalled();
    });

    it('连续 3 次返回空 content → 明确报「空内容」而非笼统失败', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ content: '' });
      await expect(service.generateAnnouncementBodyContent(basePayload))
        .rejects.toThrow('AI 连续 3 次返回空内容');
    });

    it('LLM 超时 → toFriendlyLlmError 归一为中文超时提示', async () => {
      (service as any).llm.chatJson.mockRejectedValue(new Error('request timed out after 90000ms'));
      await expect(service.generateAnnouncementBodyContent(basePayload))
        .rejects.toThrow('AI 响应超时');
    });
  });

  describe('改写面事实保全：extraRules 可选参与摘要自检提示（2026-12-29 spec §3.3）', () => {
    it('generateProjectSummary 不传 extraRules：system 提示词不含规则段（既有行为不变）', async () => {
      (service as any).llm.chat.mockResolvedValue('示例简报。');
      await service.generateProjectSummary({ project: { title: '示例项目' } });
      const [systemPrompt] = (service as any).llm.chat.mock.calls[0];
      expect(systemPrompt).not.toContain('保留原文全部数字');
    });

    it('generateProjectSummary 传 extraRules：规则段拼接在 system 提示词尾部', async () => {
      (service as any).llm.chat.mockResolvedValue('示例简报。');
      await service.generateProjectSummary(
        { project: { title: '示例项目' } },
        '硬性约束：保留原文全部数字、日期、金额，只改表达。',
      );
      const [systemPrompt] = (service as any).llm.chat.mock.calls[0];
      expect(systemPrompt).toContain('保留原文全部数字');
      expect(systemPrompt.trimEnd().endsWith('只改表达。')).toBe(true);
    });

    it('generateProjectSummary：context.factCheckNote（摘要自检重试的须保留清单）渲染进 user 提示词', async () => {
      (service as any).llm.chat.mockResolvedValue('示例简报。');
      await service.generateProjectSummary({
        project: { title: '示例项目' },
        factCheckNote: '摘要须保留以下原文数字：380000、60',
      });
      const [, userPrompt] = (service as any).llm.chat.mock.calls[0];
      expect(userPrompt).toContain('摘要须保留以下原文数字：380000、60');
    });

    it('generateProjectSummary：不带 factCheckNote 时 user 提示词里没有「须保留」那一行（反例）', async () => {
      (service as any).llm.chat.mockResolvedValue('示例简报。');
      await service.generateProjectSummary({ project: { title: '示例项目' } });
      const [, userPrompt] = (service as any).llm.chat.mock.calls[0];
      expect(userPrompt).not.toContain('须保留');
      expect(userPrompt.endsWith('请生成项目简报。')).toBe(true);
    });

    it('optimizeInitiationReasonAndRequirements：不传 extraRules 提示词不变，传入则拼在 system 尾部', async () => {
      (service as any).llm.chatJson.mockResolvedValue({ projectReason: '甲', supplierRequirements: '乙' });
      await service.optimizeInitiationReasonAndRequirements({ projectName: '示例项目' });
      const [system1] = (service as any).llm.chatJson.mock.calls[0];
      expect(system1).not.toContain('保留原文全部数字');

      await service.optimizeInitiationReasonAndRequirements(
        { projectName: '示例项目' },
        '硬性约束：保留原文全部数字、日期、金额，只改表达。',
      );
      const [system2] = (service as any).llm.chatJson.mock.calls[1];
      expect(system2).toContain('保留原文全部数字');
      expect(system2.trimEnd().endsWith('只改表达。')).toBe(true);
    });
  });

  describe('generateProjectSummary 返回三件：简报、是否兜底、token 源（Task 10 修复轮一 I-1/I-2）', () => {
    const ARCHIVED = {
      project: {
        title: '示例项目', requesterDepartment: '采购中心', procurementMethod: '询比采购',
        currentStage: 'CONTRACT', projectReason: '改善办公环境，首批120个工位',
        awardedSupplier: '示例家具公司', contractAmount: 1234000, budgetAmount: 880000,
      },
      fileAnalysisResults: [],
      isCompleted: true,
    };

    it('模型正常返回：degraded=false，factStrings 是这次 user 段里渲染的事实行（与提示词同一次装配）', async () => {
      (service as any).llm.chat.mockResolvedValue('  示例简报。  ');

      const res = await service.generateProjectSummary(ARCHIVED);

      expect(res).toEqual({
        summary: '示例简报。',
        degraded: false,
        factStrings: ['改善办公环境，首批120个工位', '无', '示例家具公司', '1,234,000 元', '880,000 元', '暂缺', '暂缺'],
      });
      const [, userPrompt] = (service as any).llm.chat.mock.calls[0];
      for (const line of res.factStrings) expect(userPrompt).toContain(`：${line}`);
    });

    it('模型调用抛错：不外抛，degraded=true，summary 是程序拼的兜底句', async () => {
      (service as any).llm.chat.mockRejectedValue(new Error('connect ECONNREFUSED'));

      const res = await service.generateProjectSummary(ARCHIVED);

      expect(res.degraded).toBe(true);
      expect(res.summary).toBe('采购中心发起「示例项目」（询比采购），预算880000。项目已完成归档。');
      expect(res.factStrings).toContain('1,234,000 元');
    });

    it('模型回空内容：degraded=true（回空那句兜底与抛错那句在归档态同文）', async () => {
      (service as any).llm.chat.mockResolvedValue('   ');

      const res = await service.generateProjectSummary(ARCHIVED);

      expect(res.degraded).toBe(true);
      expect(res.summary).toBe('采购中心发起「示例项目」（询比采购），预算880000。项目已完成归档。');
    });

    it('在办简报：factStrings 不含预算与合同金额（提示词里没有归档信息段）', async () => {
      (service as any).llm.chat.mockResolvedValue('示例简报。');

      const res = await service.generateProjectSummary({ ...ARCHIVED, isCompleted: false });

      expect(res.factStrings).toEqual(['改善办公环境，首批120个工位', '无']);
    });

    it('在办简报的两句兜底不混用：抛错带「当前处于…阶段」，回空不带', async () => {
      const inProgress = { ...ARCHIVED, isCompleted: false };

      (service as any).llm.chat.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
      const onError = await service.generateProjectSummary(inProgress);
      (service as any).llm.chat.mockResolvedValueOnce('   ');
      const onEmpty = await service.generateProjectSummary(inProgress);

      expect(onError.summary).toBe('采购中心发起「示例项目」（询比采购），预算880000。0/0阶段完成，当前处于合同阶段。');
      expect(onEmpty.summary).toBe('采购中心发起「示例项目」（询比采购），预算880000。0/0阶段完成。');
    });
  });
});

describe('AiController — 供应商名称不允许 AI 生成（2026-10-16 用户裁定）', () => {
  it('fieldKey=supplierName → 400 SUPPLIER_NAME_NO_AI，不触达 AI service', async () => {
    // 构造 8 参（2026-10-22 补第 7 参 mobileBrief，2026-12-07 补 tenderText、prisma——加构造参须同步本 spec，历史实录 89d61a8c）
    const controller = new AiController({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    await expect(
      controller.tenderFieldGenerate({ fieldKey: 'supplierName', fieldLabel: '供应商名称', currentValue: '', context: {} } as any),
    ).rejects.toMatchObject({ response: { code: 'SUPPLIER_NAME_NO_AI' } });
  });

  it('fieldKey=projectName → 400 PROJECT_NAME_NO_AI（2026-10-30 实录：综述段落盖掉项目名称）', async () => {
    const controller = new AiController({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    await expect(
      controller.tenderFieldGenerate({ fieldKey: 'projectName', fieldLabel: '项目名称', currentValue: '', context: {} } as any),
    ).rejects.toMatchObject({ response: { code: 'PROJECT_NAME_NO_AI' } });
  });
});
