import type { Express } from 'express';
import { BadRequestException, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, unlink } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { stripComments } from '../../test/helpers/strip-comments';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { getTenderTextCachePath, buildStageAnalysisFingerprint, getProjectSummaryCachePath } from './docx/file-utils';
import { ProjectManagementService, INITIATION_FIELD_SPECS, DEMAND_FIELD_SPECS } from './project-management.service';
import { AiFieldExtractService, type ExtractedFieldValue } from './ai-field-extract.service';
import { AiService } from '../ai/ai.service';
import { Prisma } from '@prisma/client';
import { formatExpertSnapshotRoster, STAGE_REQUIRED_MATERIALS } from './pmi-step-analysis-sources';
import { writeAttachmentCopy, readAttachmentBuffer, removeAttachmentCopy, removeAttachmentFiles } from '../common/attachment-object-store';
import { stat, rename } from 'node:fs/promises';

jest.mock('../common/attachment-object-store', () => ({
  readAttachmentBuffer: jest.fn(),
  writeAttachmentCopy: jest.fn(),
  removeAttachmentCopy: jest.fn(),
  removeAttachmentFiles: jest.fn(),
}));
import { BID_DEADLINE_BEFORE_OPENING_MS } from '@water-erp/shared';

// M5 基建：requireActual 摊开——未被显式 mock 的 fs 函数（copyFile/access 等）走真实实现，
// 不再是 undefined（此前新 describe 踩到即 TypeError 崩溃而非干净失败）
jest.mock('node:fs/promises', () => ({
  ...jest.requireActual('node:fs/promises'),
  mkdir: jest.fn(),
  readFile: jest.fn(),
  writeFile: jest.fn(),
  unlink: jest.fn(),
  stat: jest.fn(),
  rename: jest.fn(),
}));

// 终审 I2：parseAnnouncementFields 正路径经 mammoth——mock 掉避免依赖真实 docx
jest.mock('mammoth', () => ({
  extractRawText: jest.fn().mockResolvedValue({ value: '公告提取文本' }),
}));

describe('ProjectManagementService', () => {
  /** overrides.aiService：换入别的 AiService（如套桩 LLM 的真实实例——提示词与 token 源同源，只有两边都走真的才测得出）；
   *  返回值里的 aiService 仍是下面这个桩 */
  const makeService = (overrides: { aiService?: unknown } = {}) => {
    const aiService = {
      analyzeProjectDetail: jest.fn(),
      chat: jest.fn(),
      generateProjectSummary: jest.fn(),
      optimizeInitiationReasonAndRequirements: jest.fn(),
    };
    // 合规审查要点 mock：默认空要点（走两段式），用例可覆写注入真实要点（2026-10-13 并入步骤分析）
    const stageCompliance = {
      getRules: async (_stageKey: string) => ({ checkpoints: [], source: 'builtin' as const }),
    };
    const documentParser = {
      parse: jest.fn().mockResolvedValue(''),
      parseWithOcr: jest.fn().mockResolvedValue(''),
    };
    // 统一字段提取（2026-12-29）：真实服务套一个桩 LlmService——空正文不调模型的分支照真实走；
    // 要指定提取结果的用例 spy aiFieldExtract.extractFieldsWithAi
    const extractLlm = { chatJson: jest.fn(), getModel: jest.fn().mockReturnValue(null) };
    const aiFieldExtract = new AiFieldExtractService(extractLlm as never);

    const readFileMock = readFile as jest.MockedFunction<typeof readFile>;
    const writeFileMock = writeFile as jest.MockedFunction<typeof writeFile>;
    const mkdirMock = mkdir as jest.MockedFunction<typeof mkdir>;
    readFileMock.mockReset();
    writeFileMock.mockReset();
    mkdirMock.mockReset();

    const prisma: Record<string, any> = {
      department: {
        upsert: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'dept-1', name: 'x' }),
      },
      // 分析缓存共享层（2026-11-25）：默认 DB 无缓存（走生成路径或旧文件回落）
      systemConfig: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
        upsert: jest.fn(),
        delete: jest.fn(),
      },
      projectManagementItem: {
        create: jest.fn(),
        findMany: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        delete: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      projectManagementStage: {
        createMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        findFirstOrThrow: jest
          .fn()
          .mockResolvedValue({ id: 'stage-initiation' }),
        update: jest.fn(),
        updateMany: jest.fn(),
        deleteMany: jest.fn(),
      },
      attachment: {
        create: jest.fn(),
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest.fn(),
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        updateMany: jest.fn(),
        delete: jest.fn(),
        deleteMany: jest.fn(),
      },
      project: {
        create: jest.fn(),
        delete: jest.fn(),
      },
      procurementRound: {
        create: jest.fn(),
        findUnique: jest.fn().mockResolvedValue(null),
        delete: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
      },
      // 删除留痕（spec 2026-11-12 §4.4/§5）
      projectDeletionRecord: {
        create: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      user: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(null),
      },
      // analyzeStep 数据面（2026-10-13 扩面）：默认空结果，各用例按需覆写
      bidProject: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        // P2-5：completeProject 事务内 BID_IN_PROGRESS 复查闸（默认无活动项目=放行）
        count: jest.fn().mockResolvedValue(0),
        // P2-5：terminateProject 联动条件写（默认命中一家）
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      invitationRsvp: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      auditLog: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      announcement: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      bidRound: { findMany: jest.fn().mockResolvedValue([]) },
      bidSupplier: { findMany: jest.fn().mockResolvedValue([]) },
      bidEvaluationResult: { findMany: jest.fn().mockResolvedValue([]) },
      // 步骤分析过程数据装配（2026-12-07 扩面）：默认空链路数据，各用例按需覆写
      bidExpert: { findMany: jest.fn().mockResolvedValue([]) },
      expertInvitationLog: { findMany: jest.fn().mockResolvedValue([]) },
      bidInvalidBid: { findMany: jest.fn().mockResolvedValue([]) },
      bidOpeningSession: { findUnique: jest.fn().mockResolvedValue(null) },
      expertDispute: { findMany: jest.fn().mockResolvedValue([]) },
      bidClarification: { findMany: jest.fn().mockResolvedValue([]) },
      awardLetterDelivery: { findMany: jest.fn().mockResolvedValue([]) },
      contract: { findMany: jest.fn().mockResolvedValue([]) },
      announcementHistory: { findMany: jest.fn().mockResolvedValue([]) },
      bidScoreItem: { findMany: jest.fn().mockResolvedValue([]) },
      bidScorePoint: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (arg: ((tx: any) => unknown) | unknown[]) =>
        typeof arg === 'function' ? arg(prisma as any) : Promise.all(arg),
      ),
    };

    const storage = {
      read: jest.fn(),
      write: jest.fn(),
      delete: jest.fn(),
      download: jest.fn(),
    };

    const archiveScope = { checkStageGate: jest.fn().mockResolvedValue([]) };

    const service = new ProjectManagementService(
      prisma as never,
      { allocateProjectCode: async () => 'GB-TEST', allocateProcureCode: async () => 'GB-PROC-TEST' } as never, // gbCode
      (overrides.aiService ?? aiService) as never,
      {} as never, // llm（合同 AI 提取用；单测不触达）
      {} as never, // ocr（第 5 位必选，df6127cfa 挪入必选区；单测不触达）
      documentParser as never,
      storage as never,
      archiveScope as never, // archiveScope（DA/T103 归档范围闸门，测试可覆写缺失清单）
      {
        onTerminalAttachmentUploaded: async () => undefined,
        onTerminalAttachmentRemoved: async () => undefined,
        resolveArchiveTodo: async () => undefined,
      } as never, // archiveFlow
      stageCompliance as never, // 合规审查要点（2026-10-13 并入步骤分析，默认空要点走两段式）
      // notificationService（2026-09-21 对方项目终止特性新增依赖；2026-12-02 起删除路径
      // 连带消解 BOND_REFUND_DUE 需 resolveActionable）
      { resolveActionable: jest.fn().mockResolvedValue({ count: 0 }) } as never,
      { assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } as never, // scoreStandardValidator（2026-09-24 评分标准闸）
      {
        resolveScope: async () => ({ all: false, companyIds: ['co-test'] }),
        filter: (s: { all: boolean; companyIds: string[] }) => (s.all ? {} : { companyId: { in: s.companyIds } }),
      } as never, // companyScope（2026-10-10 leader 公司视野）
      aiFieldExtract, // aiFieldExtract（2026-12-29 统一字段提取：立项与各阶段附件的提取都走它）
    );
    return {
      service,
      prisma,
      aiService,
      stageCompliance,
      documentParser,
      aiFieldExtract,
      extractLlm,
      archiveScope,
      readFileMock,
      writeFileMock,
      mkdirMock,
      storage,
    };
  };

  it('creates a project-management item from confirmed initiation fields and seeds all six stages', async () => {
    const { service, prisma } = makeService();

    prisma.department.upsert.mockResolvedValue({
      id: 'dept-01',
      name: '采购中心',
    });
    prisma.projectManagementItem.create.mockResolvedValue({
      id: 'pm-01',
      title: '办公家具采购',
      currentStage: 'INITIATION',
      status: 'ACTIVE',
    });
    prisma.projectManagementStage.createMany.mockResolvedValue({ count: 8 });
    prisma.attachment.updateMany.mockResolvedValue({ count: 1 });

    await expect(
      service.createFromInitiation({
        requesterName: '张三',
        requesterDepartment: '采购中心',
        procurementTitle: '办公家具采购',
        procurementMethod: '公开招标',
        procurementCategory: '货物',
        procurementOrganizationForm: '自行组织',
        budgetAmount: 380000,
        isAnnualBudget: true,
        hasProcurementDemand: false,
        projectReason: '年度办公环境升级',
        supplierRequirements: '具备同类项目供货经验',
        initiationAttachment: { attachmentId: 'stg-i1' },
      }, {}, 'u-1'),
    ).resolves.toMatchObject({
      id: 'pm-01',
      currentStage: 'INITIATION',
      status: 'ACTIVE',
    });

    // 公开招标（2026-11-20）已有专属方式模板（METHOD_STAGE_TEMPLATES）——不再回落询比：
    // 03 显法定名「招标文件」、04「招标公告公示」、05「专家抽取」（与邀请招标同构）；
    // 仅立项表 → 需求步骤保留 NOT_STARTED（2026-11-16：未传文件不再裁剪步骤，建项后显示「待补充」），
    // INITIATION is COMPLETED, TENDER_DOCUMENT is the first IN_PROGRESS stage.
    const expectedStages = [
      { key: 'PROCUREMENT_DEMAND', label: '采购需求', status: 'NOT_STARTED' },
      { key: 'INITIATION', label: '采购立项', status: 'COMPLETED' },
      { key: 'TENDER_DOCUMENT', label: '招标文件', status: 'IN_PROGRESS' },
      { key: 'PUBLIC_ANNOUNCEMENT', label: '招标公告公示', status: 'NOT_STARTED' },
      { key: 'EXPERT_SELECTION', label: '专家抽取', status: 'NOT_STARTED' },
      { key: 'BID_EVALUATION', label: '开标评标', status: 'NOT_STARTED' },
      { key: 'AWARD_DECISION', label: '定标', status: 'NOT_STARTED' },
      { key: 'CONTRACT', label: '合同', status: 'NOT_STARTED' },
    ];
    expect(prisma.projectManagementStage.createMany).toHaveBeenCalledWith({
      data: expectedStages.map((stage, index) => ({
        projectManagementItemId: 'pm-01',
        stageKey: stage.key,
        stageName: stage.label,
        stageOrder: index + 1,
        // 三段式编号（2026-09-16）：mock 无公司主数据 → 公司段回退 SW
        stageCode: expect.stringMatching(new RegExp(`^SW-GK-\\d{10}-${'\\w+'}-R1$`)),
        status: stage.status,
      })),
    });
  });

  // 小额采购分支（API 直调可达，UI 五方式不含）：需求/立项步骤恒在不裁剪（2026-11-16）
  it('小额采购建项：未传表的需求/立项步骤保留 NOT_STARTED（待补充），不再按上传裁剪', async () => {
    const { service, prisma } = makeService();
    prisma.department.upsert.mockResolvedValue({ id: 'dept-01', name: '采购中心' });
    prisma.projectManagementItem.create.mockResolvedValue({ id: 'pm-small', title: '小额', status: 'ACTIVE' });
    prisma.projectManagementStage.createMany.mockResolvedValue({ count: 3 });
    prisma.attachment.updateMany.mockResolvedValue({ count: 1 });

    await service.createFromInitiation({
      requesterName: '李四',
      requesterDepartment: '采购中心',
      procurementTitle: '小额办公采购',
      procurementMethod: '小额采购',
      procurementCategory: '货物',
      procurementOrganizationForm: '自行招标',
      budgetAmount: 5000,
      isAnnualBudget: false,
      hasProcurementDemand: false,
      projectReason: '测试',
      supplierRequirements: '无',
      initiationAttachment: { attachmentId: 'stg-i1' },
    } as never, {}, 'u-1');

    const rows = prisma.projectManagementStage.createMany.mock.calls[0][0].data as Array<{
      stageKey: string; status: string;
    }>;
    expect(rows.map((r) => `${r.stageKey}:${r.status}`)).toEqual([
      'PROCUREMENT_DEMAND:NOT_STARTED', // 未传需求表 → 保留待补充
      'INITIATION:COMPLETED',
      'CONTRACT:IN_PROGRESS',
    ]);
  });

  it('returns cached project detail analysis on open and only refreshes file analysis for the requested stage', async () => {
    const { service, prisma, aiService, readFileMock } = makeService();

    prisma.projectManagementItem.findUnique.mockResolvedValue({
      id: 'pm-01',
      title: '人工智能数据分析处理工作站',
      requesterName: '测绘分院',
      requesterDepartment: '测绘分院/测绘分院 综合室',
      procurementMethod: '谈判采购',
      procurementCategory: '科技研发类采购',
      procurementOrganizationForm: '自行招标',
      budgetAmount: 250000,
      isAnnualBudget: true,
      projectReason: '需要采购用于科研工作的计算平台。',
      supplierRequirements: '具备相关经验。',
      currentStage: 'TENDER_DOCUMENT',
      status: 'ACTIVE',
      analysisSummary:
        '项目当前推进至招标文件阶段，基础立项和招标材料已覆盖主要采购目标，整体处于中段推进状态。',
      analysisUpdatedAt: new Date('2026-05-12T09:00:00.000Z'),
      stages: [
        {
          id: 'stage-initiation',
          stageKey: 'INITIATION',
          stageName: '项目立项',
          stageOrder: 1,
          status: 'COMPLETED',
          attachments: [
            {
              id: 'att-00',
              fileName: '采购立项申请表.pdf',
              objectKey: 'project-management/file-00.pdf',
              mimeType: 'application/pdf',
              fileSize: 1024,
              createdAt: new Date('2026-05-10T10:00:00.000Z'),
            },
          ],
        },
        {
          id: 'stage-tender',
          stageKey: 'TENDER_DOCUMENT',
          stageName: '招标文件',
          stageOrder: 2,
          status: 'IN_PROGRESS',
          attachments: [
            {
              id: 'att-01',
              fileName: '招标文件草案.pdf',
              objectKey: 'project-management/file-01.pdf',
              mimeType: 'application/pdf',
              fileSize: 2048,
              createdAt: new Date('2026-05-11T10:00:00.000Z'),
            },
          ],
        },
      ],
    });

    readFileMock.mockResolvedValueOnce(
      JSON.stringify({
        summary:
          '项目当前推进至招标文件阶段，基础立项和招标材料已覆盖主要采购目标，整体处于中段推进状态。',
      }),
    );

    aiService.analyzeProjectDetail.mockResolvedValue({
      summary: {
        stageMatch: '项目当前推进至招标文件阶段。',
        contentSummary:
          '项目围绕科研平台采购展开，当前进展与招标材料衔接良好。',
      },
      fileAnalyses: [
        {
          objectKey: 'project-management/file-01.pdf',
          fileName: '招标文件草案.pdf',
          stageMatch: '与招标文件步骤匹配。',
          contentSummary: '文件包含招标范围、技术条件和评审办法。',
        },
      ],
    });

    await expect(
      service.analyzeProject('pm-01', 'TENDER_DOCUMENT'),
    ).resolves.toEqual({
      summary: {
        stageMatch: '项目简报',
        contentSummary:
          '项目当前推进至招标文件阶段，基础立项和招标材料已覆盖主要采购目标，整体处于中段推进状态。',
      },
      fileAnalyses: [
        {
          objectKey: 'project-management/file-01.pdf',
          fileName: '招标文件草案.pdf',
          stageMatch: '与招标文件步骤匹配。',
          contentSummary: '文件包含招标范围、技术条件和评审办法。',
        },
      ],
    });

    expect(aiService.analyzeProjectDetail).toHaveBeenCalledWith(
      expect.objectContaining({
        project: expect.objectContaining({
          id: 'pm-01',
          currentStage: 'TENDER_DOCUMENT',
        }),
        currentStage: expect.objectContaining({
          stageKey: 'TENDER_DOCUMENT',
        }),
        files: [
          expect.objectContaining({
            fileName: '招标文件草案.pdf',
          }),
        ],
      }),
    );
  });

  it('reuses cached stage file analysis when the stage and its files have not changed', async () => {
    const { service, prisma, aiService, readFileMock } = makeService();

    prisma.projectManagementItem.findUnique.mockResolvedValue({
      id: 'pm-01',
      title: '人工智能数据分析处理工作站',
      requesterName: '测绘分院',
      requesterDepartment: '测绘分院/测绘分院 综合室',
      procurementMethod: '谈判采购',
      procurementCategory: '科技研发类采购',
      procurementOrganizationForm: '自行招标',
      budgetAmount: 250000,
      isAnnualBudget: true,
      projectReason: '需要采购用于科研工作的计算平台。',
      supplierRequirements: '具备相关经验。',
      currentStage: 'EXPERT_SELECTION',
      status: 'ACTIVE',
      analysisSummary:
        '项目当前推进至专家抽取阶段，项目前期资料已形成，当前重点是完成专家抽取支撑材料的补齐与确认。',
      analysisUpdatedAt: new Date('2026-05-13T09:00:00.000Z'),
      stages: [
        {
          id: 'stage-expert',
          stageKey: 'EXPERT_SELECTION',
          stageName: '专家抽取',
          stageOrder: 3,
          status: 'IN_PROGRESS',
          attachments: [
            {
              id: 'att-02',
              fileName: 'YXQ.png',
              objectKey: 'project-management/file-02.png',
              mimeType: 'image/png',
              fileSize: 8144,
              createdAt: new Date('2026-05-13T09:30:00.000Z'),
            },
          ],
        },
      ],
    });

    // First readFile call: project summary cache
    readFileMock.mockResolvedValueOnce(
      JSON.stringify({
        summary:
          '项目当前推进至专家抽取阶段，项目前期资料已形成，当前重点是完成专家抽取支撑材料的补齐与确认。',
      }),
    );

    // Second readFile call: stage analysis cache
    readFileMock.mockResolvedValueOnce(
      JSON.stringify({
        fingerprint:
          'EXPERT_SELECTION:project-management/file-02.png@8144@2026-05-13T09:30:00.000Z',
        files: [
          {
            objectKey: 'project-management/file-02.png',
            fileName: 'YXQ.png',
            stageMatch: '与专家抽取步骤匹配。',
            contentSummary: '文件主要记录专家抽取相关内容。',
          },
        ],
      }),
    );

    await expect(
      service.analyzeProject('pm-01', 'EXPERT_SELECTION'),
    ).resolves.toEqual({
      summary: {
        stageMatch: '项目简报',
        contentSummary:
          '项目当前推进至专家抽取阶段，项目前期资料已形成，当前重点是完成专家抽取支撑材料的补齐与确认。',
      },
      fileAnalyses: [
        {
          objectKey: 'project-management/file-02.png',
          fileName: 'YXQ.png',
          stageMatch: '与专家抽取步骤匹配。',
          contentSummary: '文件主要记录专家抽取相关内容。',
        },
      ],
    });

    expect(aiService.analyzeProjectDetail).not.toHaveBeenCalled();
  });

  describe('文件分析缓存投毒修复（2026-11-23：失败占位结果禁止被 fingerprint 固化）', () => {
    const mkAnnProject = () => ({
      id: 'pm-01',
      title: '测试项目',
      requesterName: '采购中心',
      requesterDepartment: '采购中心',
      procurementMethod: '竞价',
      procurementCategory: '工程物资',
      currentStage: 'PUBLIC_ANNOUNCEMENT',
      status: 'ACTIVE',
      projectReason: '测试事由',
      supplierRequirements: '不限',
      stages: [
        {
          id: 'stage-ann',
          stageKey: 'PUBLIC_ANNOUNCEMENT',
          stageName: '采购公告公示',
          stageOrder: 4,
          status: 'IN_PROGRESS',
          attachments: [
            {
              id: 'att-01',
              fileName: '采购公告.pdf',
              objectKey: 'project-management/file-01.pdf',
              mimeType: 'application/pdf',
              fileSize: 2048,
              createdAt: new Date('2026-05-11T10:00:00.000Z'),
            },
          ],
        },
      ],
    });

    it('analyzeProject：LLM 批次失败（degraded）不落任何缓存，简报不从占位数据生成', async () => {
      const { service, prisma, aiService, readFileMock, writeFileMock } = makeService();
      prisma.projectManagementItem.findUnique.mockResolvedValue(mkAnnProject());
      // 简报缓存 miss（ENOENT）→ 走生成路径
      readFileMock.mockRejectedValueOnce(Object.assign(new Error('enoent'), { code: 'ENOENT' }));
      aiService.analyzeProjectDetail.mockResolvedValue({
        degraded: true,
        analysis: '项目"测试项目"共1个文件。',
        fileAnalyses: [
          {
            objectKey: 'project-management/file-01.pdf',
            fileName: '采购公告.pdf',
            stageMatch: '分析失败',
            contentSummary: 'AI 服务暂不可用，已记录文件信息。',
          },
        ],
      });

      const res = await service.analyzeProject('pm-01', 'PUBLIC_ANNOUNCEMENT');

      // 响应仍含占位（当场可见反馈），但——
      expect(res.fileAnalyses).toHaveLength(1);
      expect(res.fileAnalyses[0].contentSummary).toBe('AI 服务暂不可用，已记录文件信息。');
      // 简报不得从占位数据生成
      expect(res.summary.contentSummary).toBe('项目简报生成中，请稍后点击刷新。');
      // 阶段摘要缓存 + 简报缓存一概不写
      expect(writeFileMock).not.toHaveBeenCalled();
    });

    it('analyzeProject：缓存命中的占位条目（历史投毒）视为未覆盖——重新生成而非直出', async () => {
      const { service, prisma, aiService, readFileMock } = makeService();
      const project = mkAnnProject();
      prisma.projectManagementItem.findUnique.mockResolvedValue(project);
      // readFile #1：简报缓存命中
      readFileMock.mockResolvedValueOnce(JSON.stringify({ summary: '简报已缓存。' }));
      // readFile #2：阶段缓存 fingerprint 匹配，但条目是失败占位（历史投毒形态）
      readFileMock.mockResolvedValueOnce(
        JSON.stringify({
          fingerprint: buildStageAnalysisFingerprint(
            'PUBLIC_ANNOUNCEMENT',
            project.stages[0].attachments,
          ),
          files: [
            {
              objectKey: 'project-management/file-01.pdf',
              fileName: '采购公告.pdf',
              stageMatch: '分析失败',
              contentSummary: 'AI 服务暂不可用，已记录文件信息。',
            },
          ],
        }),
      );
      aiService.analyzeProjectDetail.mockResolvedValue({
        fileAnalyses: [
          {
            objectKey: 'project-management/file-01.pdf',
            fileName: '采购公告.pdf',
            stageMatch: '与采购公告公示步骤匹配。',
            contentSummary: '重新生成的真实摘要。',
          },
        ],
      });

      const res = await service.analyzeProject('pm-01', 'PUBLIC_ANNOUNCEMENT');

      expect(aiService.analyzeProjectDetail).toHaveBeenCalledTimes(1);
      expect(res.fileAnalyses[0].contentSummary).toBe('重新生成的真实摘要。');
    });

    it('refreshProjectAnalysis：degraded 批次不落阶段缓存、不生成简报、优雅返回', async () => {
      const { service, prisma, aiService, writeFileMock } = makeService();
      prisma.projectManagementItem.findUnique.mockResolvedValue(mkAnnProject());
      // 阶段缓存 miss（readFile 默认 undefined → JSON.parse 抛错 → 走生成路径）
      aiService.analyzeProjectDetail.mockResolvedValue({
        degraded: true,
        analysis: '',
        fileAnalyses: [
          {
            objectKey: 'project-management/file-01.pdf',
            fileName: '采购公告.pdf',
            stageMatch: '分析失败',
            contentSummary: 'AI 服务暂不可用，已记录文件信息。',
          },
        ],
      });

      const res = (await service.refreshProjectAnalysis('pm-01')) as { summary: string };

      expect(typeof res.summary).toBe('string');
      expect(res.summary).not.toContain('AI 服务暂不可用');
      expect(writeFileMock).not.toHaveBeenCalled();
    });

    it('refreshProjectAnalysis：文件分析成功但简报 LLM 失败——阶段缓存照写、简报缓存不写、不 500（F3 对齐）', async () => {
      const { service, prisma, aiService, writeFileMock } = makeService();
      prisma.projectManagementItem.findUnique.mockResolvedValue(mkAnnProject());
      aiService.analyzeProjectDetail.mockResolvedValue({
        fileAnalyses: [
          {
            objectKey: 'project-management/file-01.pdf',
            fileName: '采购公告.pdf',
            stageMatch: '匹配',
            contentSummary: '健康的文件摘要。',
          },
        ],
      });
      aiService.generateProjectSummary.mockRejectedValue(
        new Error('DeepSeek LLM network error: connect ECONNREFUSED'),
      );

      const res = (await service.refreshProjectAnalysis('pm-01')) as { summary: string };

      expect(res.summary).toBe('项目简报生成中，请稍后点击刷新。');
      const summaryPath = getProjectSummaryCachePath('pm-01');
      expect(
        writeFileMock.mock.calls.some((c) => (c[0] as string) === summaryPath),
      ).toBe(false);
    });
  });

  describe('analyzeStep', () => {
    it('throws BadRequest for unsupported stageKey', async () => {
      const { service } = makeService();
      // STAGE_ANALYSIS_META 覆盖全部阶段键（含公告公示/直接采购备案），未知键才走 400 分支
      await expect(service.analyzeStep('pm-01', 'NOT_A_STAGE')).rejects.toThrow(BadRequestException);
    });

    it('accepts PUBLIC_ANNOUNCEMENT stage（公告公示阶段不再 400）', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementItem.findUnique.mockResolvedValue({
        id: 'pm-01',
        title: '测试项目',
        procurementMethod: '询比采购',
        projectCode: 'SW-XB-2026010101',
        projectReason: '',
        supplierRequirements: '',
        currentStage: 'PUBLIC_ANNOUNCEMENT',
        invitedSuppliers: null,
        expertInfo: null,
        projectOverview: null,
        stages: [{ status: 'COMPLETED', attachments: [] }],
      });
      // 无公告、无参与供应商、无材料 → 空态而非报错
      const result = await service.analyzeStep('pm-01', 'PUBLIC_ANNOUNCEMENT');
      expect(result).toEqual({ content: '', empty: true });
    });

    it('returns empty when roster is null', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementItem.findUnique.mockResolvedValue({
        id: 'pm-01',
        title: '测试项目',
        procurementMethod: '公开招标',
        procurementCategory: '工程',
        projectReason: '',
        supplierRequirements: '',
        currentStage: 'EXPERT_SELECTION',
        invitedSuppliers: null,
        expertInfo: null,
        projectOverview: null,
        // analyzeStep 前置闸门：include stages（按 stageKey 过滤），仅已完成阶段开放分析
        stages: [{ status: 'COMPLETED', attachments: [] }],
      });
      const result = await service.analyzeStep('pm-01', 'EXPERT_SELECTION');
      expect(result).toEqual({ content: '', empty: true });
    });

    it('calls AI and caches for EXPERT_SELECTION with expertInfo', async () => {
      const { service, prisma, aiService, readFileMock } = makeService();
      (aiService as any).chat = jest.fn().mockResolvedValue('抽取过程段落。\n\n最终名单段落。');
      prisma.projectManagementItem.findUnique.mockResolvedValue({
        id: 'pm-01',
        title: '岩土勘察项目',
        procurementMethod: '公开招标',
        procurementCategory: '工程',
        projectReason: '某工程勘察',
        supplierRequirements: '',
        currentStage: 'EXPERT_SELECTION',
        invitedSuppliers: null,
        expertInfo: '张三|地质部|岩土工程|高级工程师|组长\n李四|设计部|结构|工程师|成员',
        projectOverview: '岩土工程勘察',
        stages: [{ status: 'COMPLETED', attachments: [] }],
      });
      readFileMock.mockRejectedValueOnce(new Error('no cache'));

      const result = await service.analyzeStep('pm-01', 'EXPERT_SELECTION');

      expect(result).toEqual({ content: '抽取过程段落。\n\n最终名单段落。', empty: false });
      expect((aiService as any).chat).toHaveBeenCalledTimes(1);
      // 2026-11-25 缓存落 SystemConfig 共享层（原本地文件 writeFile 改 upsert）
      expect(prisma.systemConfig.create).toHaveBeenCalled();
    });

    it('injects compliance checkpoints into prompt and cache fingerprint（要点并入步骤分析）', async () => {
      const { service, prisma, aiService, stageCompliance, readFileMock } = makeService();
      const checkpoints = [
        {
          name: '回避原则',
          dimension: '抽取合规',
          criteria: '与供应商存在利害关系的专家应当回避',
          regulationRef: '《招标投标法》第三十七条',
        },
      ];
      (aiService as any).chat = jest.fn().mockResolvedValue('过程段。\n\n名单段。\n\n合规核对段。');
      (stageCompliance as any).getRules = async () => ({ checkpoints, source: 'db' });
      prisma.projectManagementItem.findUnique.mockResolvedValue({
        id: 'pm-01',
        title: '岩土勘察项目',
        procurementMethod: '公开招标',
        projectReason: '',
        supplierRequirements: '',
        currentStage: 'EXPERT_SELECTION',
        invitedSuppliers: null,
        expertInfo: '张三|地质部|岩土工程|高级工程师|组长',
        projectOverview: '岩土工程勘察',
        stages: [{ status: 'COMPLETED', attachments: [] }],
      });
      readFileMock.mockRejectedValueOnce(new Error('no cache'));

      const result = await service.analyzeStep('pm-01', 'EXPERT_SELECTION');

      expect(result).toEqual({ content: '过程段。\n\n名单段。\n\n合规核对段。', empty: false });
      const [systemPrompt, userPrompt] = (aiService as any).chat.mock.calls[0];
      // 四段式契约（2026-12-07）+ 要点/应提供材料入 prompt（名称与法规依据都可见）
      expect(systemPrompt).toContain('固定四段自然语言段落');
      expect(systemPrompt).toContain('合规审查要点');
      expect(userPrompt).toContain('回避原则');
      expect(userPrompt).toContain('《招标投标法》第三十七条');
      expect(userPrompt).toContain('专家抽取方案（专业配额）'); // 应提供材料清单入第四段核对素材
      // fingerprint 覆盖事实/时间线/结论素材/材料/应提供材料/规则 → 任一变更即失效缓存
      //（快照名册经 formatExpertSnapshotRoster 转可读文本；无链路数据时附兜底结论行）
      const factsRaw = `评标专家名册（基本信息快照，非实时）：${formatExpertSnapshotRoster('张三|地质部|岩土工程|高级工程师|组长')}`;
      const conclusionsRaw = '本项目无投标侧评标专家链路数据，名册取自基本信息快照（生成时刻可能早于后续回执/递补变化）';
      const expectedFp = createHash('sha256')
        .update(
          [factsRaw, '', conclusionsRaw, '（本阶段未上传任何材料）', STAGE_REQUIRED_MATERIALS.EXPERT_SELECTION.join('、'), `rules:${JSON.stringify(checkpoints)}`]
            .filter(Boolean)
            .join('\n|--|\n'),
        )
        .digest('hex')
        .slice(0, 16);
      // 步骤分析缓存写共享层（SystemConfig upsert，键 pm-step-analysis:*:r1）
      const stepUpsert = (prisma.systemConfig.create.mock.calls as Array<[any]>)
        .find(([a]) => a?.data?.key === 'pm-step-analysis:pm-01:expert_selection:r1');
      const cached = JSON.parse(stepUpsert![0].data.value as string);
      expect(cached.fingerprint).toBe(expectedFp);
    });

    it('feeds stage file-analysis summaries into prompt and fingerprint（审批文件内容作证据）', async () => {
      const { service, prisma, aiService, stageCompliance, readFileMock } = makeService();
      const checkpoints = [{ name: '立项审批', dimension: '审批合规', criteria: '立项须经相应权限审批并留痕', regulationRef: '《采购管理办法》第三章' }];
      (aiService as any).chat = jest.fn().mockResolvedValue('过程段。\n\n事实段。\n\n合规核对段。');
      (stageCompliance as any).getRules = async () => ({ checkpoints, source: 'db' });
      prisma.projectManagementItem.findUnique.mockResolvedValue({
        id: 'pm-01',
        title: '岩土勘察项目',
        procurementMethod: '公开招标',
        projectReason: '某工程勘察',
        supplierRequirements: '',
        currentStage: 'INITIATION',
        invitedSuppliers: null,
        expertInfo: null,
        projectOverview: '岩土工程勘察',
        stages: [{
          status: 'COMPLETED',
          note: ' 立项审批表已归档，豁免预算批复（流标重招） ', // 留痕：阶段备注（含豁免理由）
          completedAt: new Date('2026-10-01T08:00:00Z'),
          attachments: [{ fileName: '立项审批表.docx', objectKey: 'pm/approval.docx' }],
        }],
      });
      // 第 1 次 readFile = 文件分析缓存（命中内容摘要）；第 2 次 = 步骤分析缓存（无）
      readFileMock
        .mockResolvedValueOnce(JSON.stringify({
          files: [{ objectKey: 'pm/approval.docx', fileName: '立项审批表.docx', contentSummary: '载明经分管领导批准，预算金额 380,000 元，签章齐全' }],
        }))
        .mockRejectedValueOnce(new Error('no cache'));

      const result = await service.analyzeStep('pm-01', 'INITIATION');

      expect(result.empty).toBe(false);
      const [systemPrompt, userPrompt] = (aiService as any).chat.mock.calls[0];
      // 审批充分性指令 + 材料摘要 + 备注留痕都进入 prompt
      expect(systemPrompt).toContain('充分性');
      expect(userPrompt).toContain('立项审批表.docx：载明经分管领导批准');
      expect(userPrompt).toContain('阶段备注（含豁免理由）：立项审批表已归档');
      // fingerprint 含材料摘要与留痕时间线 → 材料/留痕变更即失效
      const filesBlock = '- 立项审批表.docx：载明经分管领导批准，预算金额 380,000 元，签章齐全';
      const timelineRaw = ['阶段备注（含豁免理由）：立项审批表已归档，豁免预算批复（流标重招）', '本阶段完成时间：2026-10-01 08:00'].join('\n');
      const conclusionsRaw = '本阶段无独立采购需求记录，需求要素并入立项登记';
      const stepUpsert = (prisma.systemConfig.create.mock.calls as Array<[any]>)
        .find(([a]) => a?.data?.key === 'pm-step-analysis:pm-01:initiation:r1');
      const cached = JSON.parse(stepUpsert![0].data.value as string);
      const expectedFp = createHash('sha256')
        .update(
          ['立项事由：某工程勘察', timelineRaw, conclusionsRaw, filesBlock, STAGE_REQUIRED_MATERIALS.INITIATION.join('、'), `rules:${JSON.stringify(checkpoints)}`]
            .filter(Boolean)
            .join('\n|--|\n'),
        )
        .digest('hex')
        .slice(0, 16);
      expect(cached.fingerprint).toBe(expectedFp);
    });

    // ── 共享层稳健语义（2026-11-25 稳健轮）──────────────────────────────
    const mkExpertProject = () => ({
      id: 'pm-01',
      title: '岩土勘察项目',
      procurementMethod: '公开招标',
      procurementCategory: '工程',
      projectReason: '',
      supplierRequirements: '',
      currentStage: 'EXPERT_SELECTION',
      invitedSuppliers: null,
      expertInfo: '张三|地质部|岩土工程|高级工程师|组长',
      projectOverview: '岩土工程勘察',
      stages: [{ status: 'COMPLETED', attachments: [], round: 1 }],
    });
    const expertFp = () => createHash('sha256')
      .update(
        [
          `评标专家名册（基本信息快照，非实时）：${formatExpertSnapshotRoster('张三|地质部|岩土工程|高级工程师|组长')}`,
          '',
          '本项目无投标侧评标专家链路数据，名册取自基本信息快照（生成时刻可能早于后续回执/递补变化）',
          '（本阶段未上传任何材料）',
          STAGE_REQUIRED_MATERIALS.EXPERT_SELECTION.join('、'),
          `rules:${JSON.stringify([])}`,
        ]
          .filter(Boolean)
          .join('\n|--|\n'),
      )
      .digest('hex')
      .slice(0, 16);

    it('DB 缓存命中（同指纹）直接返回既有内容，不再跑 LLM', async () => {
      const { service, prisma, aiService } = makeService();
      (aiService as any).chat = jest.fn().mockResolvedValue('不应生成的输出');
      prisma.projectManagementItem.findUnique.mockResolvedValue(mkExpertProject());
      prisma.systemConfig.findUnique.mockResolvedValue({
        key: 'pm-step-analysis:pm-01:expert_selection:r1',
        value: JSON.stringify({ fingerprint: expertFp(), content: '既有步骤分析内容' }),
      });

      const result = await service.analyzeStep('pm-01', 'EXPERT_SELECTION');

      expect(result).toEqual({ content: '既有步骤分析内容', empty: false });
      expect((aiService as any).chat).not.toHaveBeenCalled();
    });

    it('跨实例并发收敛：create 抢占失败且既有行同指纹 → 响应采用先写入者的内容', async () => {
      const { service, prisma, aiService } = makeService();
      (aiService as any).chat = jest.fn().mockResolvedValue('本次新生成的内容');
      prisma.projectManagementItem.findUnique.mockResolvedValue(mkExpertProject());
      prisma.systemConfig.create.mockRejectedValueOnce(new Error('P2002 unique'));
      prisma.systemConfig.findUnique
        .mockResolvedValueOnce(null) // filesBlock 阶段文件缓存读（miss → 文件名降级）
        .mockResolvedValueOnce(null) // 步骤缓存初始读（miss → 生成）
        .mockResolvedValueOnce({    // claim 时既有行（他实例同指纹先写入）
          key: 'pm-step-analysis:pm-01:expert_selection:r1',
          value: JSON.stringify({ fingerprint: expertFp(), content: '他实例先写入的内容' }),
        });

      const result = await service.analyzeStep('pm-01', 'EXPERT_SELECTION');

      // 收敛语义：本次确实生成过，但同指纹先写入者为准——响应与缓存同为既有内容
      expect((aiService as any).chat).toHaveBeenCalledTimes(1);
      expect(result.content).toBe('他实例先写入的内容');
    });

    it('analyzeProject：简报 single-flight 双检——排队窗口内已有缓存即直取，不重复生成', async () => {
      const { service, prisma, aiService, readFileMock } = makeService();
      const attachment = {
        id: 'att-01',
        fileName: '采购公告.pdf',
        objectKey: 'project-management/file-01.pdf',
        mimeType: 'application/pdf',
        fileSize: 2048,
        createdAt: new Date('2026-05-11T10:00:00.000Z'),
      };
      prisma.projectManagementItem.findUnique.mockResolvedValue({
        id: 'pm-01',
        title: '测试项目',
        requesterName: '采购中心',
        requesterDepartment: '采购中心',
        procurementMethod: '竞价',
        procurementCategory: '工程物资',
        currentStage: 'PUBLIC_ANNOUNCEMENT',
        status: 'ACTIVE',
        projectReason: '测试事由',
        supplierRequirements: '不限',
        awardedSupplier: null,
        budgetAmount: null,
        contractAmount: null,
        expertInfo: null,
        biddingUnits: null,
        stages: [{
          id: 'stage-ann',
          stageKey: 'PUBLIC_ANNOUNCEMENT',
          stageName: '采购公告公示',
          stageOrder: 4,
          status: 'IN_PROGRESS',
          round: 1,
          attachments: [attachment],
        }],
      });
      // readFile 序：①简报 legacy（miss）②阶段文件 legacy（同指纹命中，免生成）
      readFileMock
        .mockRejectedValueOnce(Object.assign(new Error('enoent'), { code: 'ENOENT' }))
        .mockResolvedValueOnce(JSON.stringify({
          fingerprint: `PUBLIC_ANNOUNCEMENT:${attachment.objectKey}@${attachment.fileSize}@${attachment.createdAt.toISOString()}`,
          files: [{
            objectKey: attachment.objectKey,
            fileName: attachment.fileName,
            stageMatch: '与采购公告公示步骤匹配。',
            contentSummary: '公告文件摘要。',
          }],
        }));
      // findUnique 序：①简报初始读（miss）②阶段缓存读（miss→走 legacy）③班机双检（命中他请求刚落的缓存）
      prisma.systemConfig.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          key: 'pm-summary:pm-01',
          value: JSON.stringify({ summary: '他请求刚生成的简报' }),
        });

      const res = await service.analyzeProject('pm-01', 'PUBLIC_ANNOUNCEMENT');

      expect(res.summary.contentSummary).toBe('他请求刚生成的简报');
      expect(aiService.generateProjectSummary).not.toHaveBeenCalled();
    });
  });

  it('rejects completing a non-contract stage out of order', async () => {
    const { service, prisma } = makeService();

    prisma.projectManagementItem.findUnique.mockResolvedValue({
      id: 'pm-01',
      currentStage: 'TENDER_DOCUMENT',
      status: 'ACTIVE',
      title: '办公家具采购',
      procurementMethod: '公开招标',
      requesterDepartment: '采购中心',
      budgetAmount: 380000,
    });
    prisma.projectManagementStage.findMany.mockResolvedValue([
      { stageKey: 'INITIATION', status: 'COMPLETED', attachments: [] },
      { stageKey: 'TENDER_DOCUMENT', status: 'IN_PROGRESS', attachments: [] },
      { stageKey: 'EXPERT_SELECTION', status: 'NOT_STARTED', attachments: [] },
      { stageKey: 'BID_EVALUATION', status: 'NOT_STARTED', attachments: [] },
      { stageKey: 'AWARD_DECISION', status: 'NOT_STARTED', attachments: [] },
      { stageKey: 'CONTRACT', status: 'NOT_STARTED', attachments: [] },
    ]);

    await expect(
      service.completeProject('pm-01', {
        confirmedCompleted: true,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('archives a contract-complete project and creates a procurement ledger record', async () => {
    const { service, prisma } = makeService();

    prisma.projectManagementItem.findUnique.mockResolvedValue({
      id: 'pm-01',
      title: '办公家具采购',
      requesterName: '张三',
      requesterDepartment: '采购中心',
      procurementMethod: '公开招标',
      procurementCategory: '货物',
      procurementOrganizationForm: '自行组织',
      budgetAmount: 380000,
      currentStage: 'CONTRACT',
      status: 'ACTIVE',
      departmentNumber: 'CS-001',
    });
    prisma.projectManagementStage.findMany.mockResolvedValue([
      {
        stageKey: 'INITIATION',
        status: 'COMPLETED',
        attachments: [{ id: 'a1' }],
      },
      {
        stageKey: 'TENDER_DOCUMENT',
        status: 'COMPLETED',
        attachments: [{ id: 'a2' }],
      },
      {
        stageKey: 'EXPERT_SELECTION',
        status: 'COMPLETED',
        attachments: [{ id: 'a3' }],
      },
      {
        stageKey: 'BID_EVALUATION',
        status: 'COMPLETED',
        attachments: [{ id: 'a4' }],
      },
      {
        stageKey: 'AWARD_DECISION',
        status: 'COMPLETED',
        attachments: [{ id: 'a5' }],
      },
      {
        stageKey: 'CONTRACT',
        status: 'COMPLETED',
        attachments: [{ id: 'a6' }],
      },
    ]);
    prisma.department.upsert.mockResolvedValue({
      id: 'dept-01',
      name: '采购中心',
    });
    prisma.project.create.mockResolvedValue({
      id: 'project-01',
      name: '办公家具采购',
    });
    prisma.procurementRound.create.mockResolvedValue({ id: 'round-01' });
    prisma.projectManagementItem.update.mockResolvedValue({
      id: 'pm-01',
      status: 'ARCHIVED',
      archivedProcurementRoundId: 'round-01',
    });

    await expect(
      service.completeProject('pm-01', { confirmedCompleted: true }),
    ).resolves.toMatchObject({
      id: 'pm-01',
      status: 'ARCHIVED',
      archivedProcurementRoundId: 'round-01',
    });

    expect(prisma.procurementRound.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          procurementMethod: '公开招标',
          budgetAmount: 380000,
        }),
      }),
    );
  });

  it('rejects completing while a linked bid project is still in flight (409 BID_IN_PROGRESS)', async () => {
    // 2026-10-19 实例（TP-2026101901 谈判采购001）：PMI 归档时投标侧卡 EVALUATING——
    // 专家门户「已完结待归档」、供应商端流程条僵尸滞留；归档前须先收口投标侧。
    const { service, prisma } = makeService();

    prisma.projectManagementItem.findUnique.mockResolvedValue({
      id: 'pm-01',
      title: '谈判采购测试',
      requesterDepartment: '采购中心',
      procurementMethod: '谈判采购',
      budgetAmount: 100000,
      currentStage: 'CONTRACT',
      status: 'ACTIVE',
    });
    prisma.projectManagementStage.findMany.mockResolvedValue([
      { stageKey: 'CONTRACT', status: 'COMPLETED', attachments: [] },
    ]);
    prisma.bidProject.findMany.mockResolvedValue([
      { id: 'bp-01', name: '谈判采购测试', stage: 'EVALUATING' },
    ]);

    await expect(
      service.completeProject('pm-01', { confirmedCompleted: true }),
    ).rejects.toMatchObject({ response: { code: 'BID_IN_PROGRESS' } });

    expect(prisma.projectManagementItem.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'ARCHIVED' }),
      }),
    );
  });

  it('rejects allowIncomplete on a non-imported project (400 ALLOW_INCOMPLETE_IMPORT_ONLY)', async () => {
    // 2026-12-11 用户裁定（审计 N7）：allowIncomplete 只绑历史导入项目（importedAt）——
    // 在办项目未走完合同阶段不允许带过归档。
    const { service, prisma } = makeService();

    prisma.projectManagementItem.findUnique.mockResolvedValue({
      id: 'pm-01',
      title: '谈判采购测试',
      requesterName: '张三',
      requesterDepartment: '采购中心',
      procurementMethod: '谈判采购',
      procurementCategory: '服务',
      budgetAmount: 100000,
      currentStage: 'AWARD_DECISION',
      status: 'ACTIVE',
      importedAt: null,
    });
    prisma.bidProject.findMany.mockResolvedValue([]);

    await expect(
      service.completeProject('pm-01', { confirmedCompleted: true, allowIncomplete: true }),
    ).rejects.toMatchObject({ response: { code: 'ALLOW_INCOMPLETE_IMPORT_ONLY' } });

    expect(prisma.procurementRound.create).not.toHaveBeenCalled();
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'ARCHIVED' }),
      }),
    );
  });

  it('allows allowIncomplete archiving for a history-imported project (importedAt marked)', async () => {
    const { service, prisma } = makeService();

    prisma.projectManagementItem.findUnique.mockResolvedValue({
      id: 'pm-01',
      title: '2024年历史项目',
      requesterName: '张三',
      requesterDepartment: '采购中心',
      procurementMethod: '谈判采购',
      procurementCategory: '服务',
      budgetAmount: 100000,
      currentStage: 'AWARD_DECISION',
      status: 'ACTIVE',
      importedAt: new Date('2026-11-30T08:00:00Z'),
    });
    // 末阶段未完成——allowInactive 本就为跳过该闸而设（导入项目无阶段过程数据）
    prisma.projectManagementStage.findMany.mockResolvedValue([
      { stageKey: 'CONTRACT', status: 'NOT_STARTED', attachments: [] },
    ]);
    prisma.bidProject.findMany.mockResolvedValue([]);
    prisma.department.upsert.mockResolvedValue({ id: 'dept-01', name: '采购中心' });
    prisma.project.create.mockResolvedValue({ id: 'project-01' });
    prisma.procurementRound.create.mockResolvedValue({ id: 'round-01' });
    prisma.projectManagementItem.update.mockResolvedValue({
      id: 'pm-01',
      status: 'ARCHIVED',
      archivedProcurementRoundId: 'round-01',
    });

    await expect(
      service.completeProject('pm-01', { confirmedCompleted: true, allowIncomplete: true }),
    ).resolves.toMatchObject({ status: 'ARCHIVED' });
    expect(prisma.procurementRound.create).toHaveBeenCalled();
  });

  it('allows completing when linked bid projects are all terminal (ABORTED/ARCHIVED)', async () => {
    const { service, prisma } = makeService();

    prisma.projectManagementItem.findUnique.mockResolvedValue({
      id: 'pm-01',
      title: '谈判采购测试',
      requesterName: '张三',
      requesterDepartment: '采购中心',
      procurementMethod: '谈判采购',
      procurementCategory: '服务',
      budgetAmount: 100000,
      currentStage: 'CONTRACT',
      status: 'ACTIVE',
    });
    prisma.projectManagementStage.findMany.mockResolvedValue([
      { stageKey: 'CONTRACT', status: 'COMPLETED', attachments: [{ id: 'a1' }] },
    ]);
    // 轮次已终局（流标/归档）不阻塞——按 where.stage.in 过滤模拟真实查询；
    // 快照回写路径（无 stage 过滤）同 mock 消费全量行
    prisma.bidProject.findMany.mockImplementation((args?: { where?: { stage?: { in?: string[] } } }) => {
      const all = [
        { id: 'bp-01', name: '谈判采购测试', stage: 'ARCHIVED' },
        { id: 'bp-00', name: '谈判采购测试·首轮', stage: 'ABORTED' },
      ];
      const inStages = args?.where?.stage?.in;
      return Promise.resolve(inStages ? all.filter((bp) => inStages.includes(bp.stage)) : all);
    });
    prisma.department.upsert.mockResolvedValue({ id: 'dept-01', name: '采购中心' });
    prisma.project.create.mockResolvedValue({ id: 'project-01' });
    prisma.procurementRound.create.mockResolvedValue({ id: 'round-01' });
    prisma.projectManagementItem.update.mockResolvedValue({
      id: 'pm-01',
      status: 'ARCHIVED',
      archivedProcurementRoundId: 'round-01',
    });

    await expect(
      service.completeProject('pm-01', { confirmedCompleted: true }),
    ).resolves.toMatchObject({ status: 'ARCHIVED' });
  });

  it('rejects completing a tail PMI stage while the linked bid project is still in flight (409 BID_IN_PROGRESS)', async () => {
    // 2026-10-19 续：手工 PATCH 阶段曾可绕过「归档解锁定标」正门（syncPmStage 只在
    // archiveAll 里推进）——开标评标/定标/合同/备案表完成前投标侧必须已终局。
    const { service, prisma } = makeService();

    prisma.projectManagementItem.findUnique.mockResolvedValue({
      status: 'ACTIVE',
      id: 'pm-01',
      currentStage: 'BID_EVALUATION',
      currentRound: 1,
    });
    prisma.projectManagementStage.findFirst.mockResolvedValue({
      id: 'stage-bid-eval',
      stageKey: 'BID_EVALUATION',
      stageOrder: 7,
      round: 1,
      status: 'IN_PROGRESS',
    });
    prisma.bidProject.findMany.mockResolvedValue([
      { id: 'bp-01', name: '谈判采购测试', stage: 'EVALUATING' },
    ]);

    await expect(
      service.updateStage('pm-01', 'BID_EVALUATION', { status: 'COMPLETED' }),
    ).rejects.toMatchObject({ response: { code: 'BID_IN_PROGRESS' } });

    expect(prisma.projectManagementStage.update).not.toHaveBeenCalled();
  });

  it('allows completing a tail PMI stage when the linked bid project is terminal (ARCHIVED/ABORTED)', async () => {
    const { service, prisma } = makeService();

    prisma.projectManagementItem.findUnique.mockResolvedValue({
      status: 'ACTIVE',
      id: 'pm-01',
      currentStage: 'BID_EVALUATION',
      currentRound: 1,
      // refreshProjectAnalysis 二次查询 include.stages——空附件走空简报缓存路径
      stages: [],
    });
    prisma.projectManagementStage.findFirst.mockResolvedValue({
      id: 'stage-bid-eval',
      stageKey: 'BID_EVALUATION',
      stageOrder: 7,
      round: 1,
      status: 'IN_PROGRESS',
    });
    // 阶段闸查同轮活动态（空=已终局）；后续 nextStage 推进的 findMany（无 stage 过滤）回退全量
    prisma.bidProject.findMany.mockImplementation((args?: { where?: { stage?: { in?: string[] } } }) => {
      const all = [{ id: 'bp-01', name: '谈判采购测试', stage: 'ARCHIVED' }];
      const inStages = args?.where?.stage?.in;
      return Promise.resolve(inStages ? all.filter((bp) => inStages.includes(bp.stage)) : []);
    });
    prisma.projectManagementStage.update.mockResolvedValue({
      id: 'stage-bid-eval', stageKey: 'BID_EVALUATION', status: 'COMPLETED',
    });

    await expect(
      service.updateStage('pm-01', 'BID_EVALUATION', { status: 'COMPLETED' }),
    ).resolves.toBeTruthy();
    expect(prisma.projectManagementStage.update).toHaveBeenCalled();
  });

  it('已归档/已终止 PMI 拒绝变更（409 PMI_NOT_ACTIVE）——updateStage/deleteAttachment/addStageAttachment 三代表面零写入', async () => {
    // 2026-10-19 复查：PMI 写端点群缺 status 闸，归档/终止项目在 API 层仍可改阶段/传删附件
    // （UI 只读挡不住直调；本日 TP-2026101901 即 API 层绕行实例）。
    const { service, prisma } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ id: 'pm-01', status: 'ARCHIVED', currentStage: 'CONTRACT', currentRound: 1 });
    prisma.projectManagementStage.findFirst.mockResolvedValue({ id: 's1', stageKey: 'CONTRACT', stageOrder: 9, round: 1, status: 'COMPLETED' });
    prisma.attachment.findUnique.mockResolvedValue({ id: 'a1', fileName: '合同.pdf', projectManagementItemId: 'pm-01', objectKey: 'k', projectManagementStageId: 's1' });

    await expect(service.updateStage('pm-01', 'CONTRACT', { status: 'COMPLETED' }))
      .rejects.toMatchObject({ response: { code: 'PMI_NOT_ACTIVE' } });
    await expect(service.deleteAttachment('pm-01', 'a1'))
      .rejects.toMatchObject({ response: { code: 'PMI_NOT_ACTIVE' } });
    await expect(
      service.addStageAttachment('pm-01', 'CONTRACT', { originalname: 'x.pdf', mimetype: 'application/pdf', buffer: Buffer.from('x'), size: 1 } as Express.Multer.File, 'u1'),
    ).rejects.toMatchObject({ response: { code: 'PMI_NOT_ACTIVE' } });

    expect(prisma.projectManagementStage.update).not.toHaveBeenCalled();
    expect(prisma.attachment.delete).not.toHaveBeenCalled();
  });

  describe('旧轮内容只读闸 PAST_ROUND_READONLY（2026-10-26 补漏：内容级写端点服务端兜底）', () => {
    const setup = (prisma: Record<string, any>, opts?: { stageId?: string | null; itemId?: string }) => {
      // PMI 第 2 轮进行中；附件挂第 1 轮（旧轮）阶段
      prisma.projectManagementItem.findUnique.mockResolvedValue({
        id: 'pm-01', status: 'ACTIVE', currentRound: 2,
      });
      prisma.projectManagementStage.findUnique.mockResolvedValue({ id: 's-old', round: 1 });
      prisma.attachment.findUnique.mockResolvedValue({
        id: 'a1', fileName: '采购文件.docx', objectKey: 'k1',
        projectManagementItemId: opts?.itemId ?? 'pm-01',
        projectManagementStageId: opts?.stageId === undefined ? 's-old' : opts.stageId,
      });
    };

    it('deleteAttachment：旧轮附件拒绝删除（409），附件零删除', async () => {
      const { service, prisma } = makeService();
      setup(prisma);
      await expect(service.deleteAttachment('pm-01', 'a1'))
        .rejects.toMatchObject({ response: { code: 'PAST_ROUND_READONLY' } });
      expect(prisma.attachment.delete).not.toHaveBeenCalled();
    });

    it('saveAttachmentParagraphs / saveAttachmentHtml / replaceAttachmentWithText：旧轮附件正文不可写（409）', async () => {
      const { service, prisma } = makeService();
      setup(prisma);
      await expect(service.saveAttachmentParagraphs('pm-01', { attachmentId: 'a1', paragraphs: [] }))
        .rejects.toMatchObject({ response: { code: 'PAST_ROUND_READONLY' } });
      await expect(service.saveAttachmentHtml('pm-01', { attachmentId: 'a1', html: '<p>x</p>' }))
        .rejects.toMatchObject({ response: { code: 'PAST_ROUND_READONLY' } });
      await expect(service.replaceAttachmentWithText('pm-01', 'a1', '新文本', '新文件.docx'))
        .rejects.toMatchObject({ response: { code: 'PAST_ROUND_READONLY' } });
    });

    it('addStageAttachment：显式传旧轮 round 直传被拒（409）——此前唯一穿透路径', async () => {
      const { service, prisma } = makeService();
      setup(prisma);
      prisma.projectManagementStage.findFirst.mockResolvedValue({ id: 's-old', round: 1, attachments: [] });
      await expect(
        service.addStageAttachment('pm-01', 'TENDER_DOCUMENT', {
          originalname: 'x.pdf', mimetype: 'application/pdf', buffer: Buffer.from('x'), size: 1,
        } as Express.Multer.File, 'u1', 1),
      ).rejects.toMatchObject({ response: { code: 'PAST_ROUND_READONLY' } });
      expect(prisma.attachment.create).not.toHaveBeenCalled();
    });

    it('属主校验补漏：附件属他项目 → 拒绝（段落/HTML/文本替换三端点此前裸按 id 取行无属主查）', async () => {
      const { service, prisma } = makeService();
      setup(prisma, { itemId: 'pm-other' });
      await expect(service.saveAttachmentParagraphs('pm-01', { attachmentId: 'a1', paragraphs: [] }))
        .rejects.toThrow('该附件不属于当前项目。');
      await expect(service.saveAttachmentHtml('pm-01', { attachmentId: 'a1', html: '<p>x</p>' }))
        .rejects.toThrow('该附件不属于当前项目。');
      await expect(service.replaceAttachmentWithText('pm-01', 'a1', 't', 'f.docx'))
        .rejects.toThrow('该附件不属于当前项目。');
    });

    it('当前轮附件不受影响：deleteAttachment 放行到删除（回归）', async () => {
      const { service, prisma } = makeService();
      setup(prisma);
      prisma.projectManagementStage.findUnique.mockResolvedValue({
        id: 's-cur', round: 2, stageKey: 'TENDER_DOCUMENT', status: 'IN_PROGRESS', officialTenderAttachmentId: null,
      });
      await expect(service.deleteAttachment('pm-01', 'a1')).resolves.toBeTruthy();
      expect(prisma.attachment.delete).toHaveBeenCalledWith({ where: { id: 'a1' } });
    });
  });

  it('rejects marking a later stage complete before the current stage finishes', async () => {
    const { service, prisma } = makeService();

    prisma.projectManagementStage.findFirst.mockResolvedValue({
      id: 'stage-contract',
      stageKey: 'CONTRACT',
      status: 'NOT_STARTED',
      projectManagementItemId: 'pm-01',
    });
    prisma.projectManagementItem.findUnique.mockResolvedValue({
      status: 'ACTIVE',
      id: 'pm-01',
      currentStage: 'TENDER_DOCUMENT',
    });

    await expect(
      service.updateStage('pm-01', 'CONTRACT', { status: 'COMPLETED' }),
    ).rejects.toThrow('请先完成当前阶段后再推进下一阶段。');
  });

  it('allows the current stage to complete and advances the next stage', async () => {
    const { service, prisma, aiService, readFileMock } = makeService();

    // P1-12：完成实质校验的放行前提（采购文件阶段 ≥1 附件）
    // 评分标准闸（2026-09-24）：公开招标→comprehensive，本用例聚焦阶段推进——BP 已配置
    prisma.bidProject = { findFirst: jest.fn().mockResolvedValue({ id: 'bp-1', evaluationMethod: 'comprehensive' }) };
    prisma.attachment = { count: jest.fn().mockResolvedValue(1) };
    prisma.invitationRsvp = { count: jest.fn().mockResolvedValue(1), findMany: jest.fn().mockResolvedValue([{ supplierId: 's1', status: 'ACCEPTED', respondedAt: new Date() }]) };
    prisma.bidExpert = { count: jest.fn().mockResolvedValue(1) };

    prisma.projectManagementStage.findFirst.mockResolvedValue({
      id: 'stage-tender',
      stageKey: 'TENDER_DOCUMENT',
      status: 'IN_PROGRESS',
      projectManagementItemId: 'pm-01',
      officialTenderAttachmentId: 'att-official', // 正式盖章版闸（2026-09-26）：已选定放行
    });
    prisma.projectManagementItem.findUnique.mockResolvedValue({
      status: 'ACTIVE',
      id: 'pm-01',
      title: '办公家具采购',
      requesterName: '张三',
      requesterDepartment: '采购中心',
      procurementMethod: '公开招标',
      procurementCategory: '货物',
      procurementOrganizationForm: '自行组织',
      budgetAmount: 380000,
      projectReason: '年度办公环境升级',
      supplierRequirements: '具备同类项目供货经验',
      currentStage: 'TENDER_DOCUMENT',
      stages: [
        {
          id: 'stage-tender',
          stageKey: 'TENDER_DOCUMENT',
          stageName: '招标文件',
          stageOrder: 2,
          status: 'IN_PROGRESS',
          attachments: [],
        },
      ],
    });
    prisma.projectManagementStage.update.mockResolvedValue({
      id: 'stage-tender',
      status: 'COMPLETED',
    });
    prisma.projectManagementStage.updateMany.mockResolvedValue({ count: 1 });
    prisma.projectManagementItem.update.mockResolvedValue({
      id: 'pm-01',
      currentStage: 'SUPPLIER_INVITATION',
    });
    aiService.analyzeProjectDetail.mockResolvedValue({
      summary: {
        stageMatch: '项目简报',
        contentSummary: '项目推进顺利。',
      },
      fileAnalyses: [],
    });

    await expect(
      service.updateStage('pm-01', 'TENDER_DOCUMENT', { status: 'COMPLETED' }),
    ).resolves.toMatchObject({
      id: 'stage-tender',
      status: 'COMPLETED',
    });

    // TENDER_DOCUMENT 完成后,下一阶段是 SUPPLIER_INVITATION(供应商邀请)
    expect(prisma.projectManagementStage.updateMany).toHaveBeenCalledWith({
      where: {
        projectManagementItemId: 'pm-01',
        stageKey: 'SUPPLIER_INVITATION',
        status: 'NOT_STARTED',
      },
      data: { status: 'IN_PROGRESS' },
    });
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith({
      where: { id: 'pm-01' },
      data: { currentStage: 'SUPPLIER_INVITATION' },
    });
  });

  it('allows completing procurement demand in small purchase and advances contract stage', async () => {
    const { service, prisma, aiService } = makeService();

    prisma.projectManagementStage.findFirst.mockResolvedValue({
      id: 'stage-demand',
      stageKey: 'PROCUREMENT_DEMAND',
      status: 'IN_PROGRESS',
      projectManagementItemId: 'pm-small',
    });
    prisma.projectManagementItem.findUnique.mockResolvedValue({
      status: 'ACTIVE',
      id: 'pm-small',
      title: '小额打印服务',
      requesterName: '张三',
      requesterDepartment: '采购中心',
      procurementMethod: '小额采购',
      procurementCategory: '其他',
      procurementOrganizationForm: '自行组织',
      budgetAmount: 3000,
      projectReason: '日常办公需要',
      supplierRequirements: '按需交付',
      currentStage: 'PROCUREMENT_DEMAND',
      stages: [
        {
          id: 'stage-demand',
          stageKey: 'PROCUREMENT_DEMAND',
          stageName: '采购需求',
          stageOrder: 1,
          status: 'IN_PROGRESS',
          attachments: [],
        },
        {
          id: 'stage-contract',
          stageKey: 'CONTRACT',
          stageName: '合同',
          stageOrder: 2,
          status: 'NOT_STARTED',
          attachments: [],
        },
      ],
    });
    prisma.projectManagementStage.update.mockResolvedValue({
      id: 'stage-demand',
      status: 'COMPLETED',
    });
    prisma.projectManagementStage.findMany.mockResolvedValue([
      { stageKey: 'PROCUREMENT_DEMAND', stageName: '采购需求', stageOrder: 1 },
      { stageKey: 'CONTRACT', stageName: '合同', stageOrder: 2 },
    ]);
    prisma.projectManagementStage.updateMany.mockResolvedValue({ count: 1 });
    prisma.projectManagementItem.update.mockResolvedValue({
      id: 'pm-small',
      currentStage: 'CONTRACT',
    });
    aiService.analyzeProjectDetail.mockResolvedValue({
      summary: {
        stageMatch: '项目简报',
        contentSummary: '项目推进顺利。',
      },
      fileAnalyses: [],
    });

    await expect(
      service.updateStage('pm-small', 'PROCUREMENT_DEMAND', { status: 'COMPLETED' }),
    ).resolves.toMatchObject({
      id: 'stage-demand',
      status: 'COMPLETED',
    });

    expect(prisma.projectManagementStage.updateMany).toHaveBeenCalledWith({
      where: {
        projectManagementItemId: 'pm-small',
        stageKey: 'CONTRACT',
        status: 'NOT_STARTED',
      },
      data: { status: 'IN_PROGRESS' },
    });
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith({
      where: { id: 'pm-small' },
      data: { currentStage: 'CONTRACT' },
    });
  });

  describe('deletePermanently 终版（spec 2026-11-12 §9：直删留痕+四闸）', () => {
    const USER = { sub: 'u-1', username: '张三', role: 'staff' } as any;

    // 直删路径：TERMINATED 项目从已终止卡片移除，无 recycledAt（暂存态已废除）
    const BASE_PROJECT = {
      id: 'pm-01', status: 'TERMINATED', createdById: 'u-1',
      archiveExportedAt: null, recycledAt: null,
      title: '已终止的测试项目', projectCode: 'TP-2026-01',
      requesterName: '李四', requesterDepartment: '采购中心',
      procurementMethod: '公开招标', budgetAmount: 100000,
      companyId: 'co-1', companyName: '四川水发',
      terminatedAt: new Date('2026-10-01'), terminationReason: '需求取消',
      terminatedStage: '采购文件', terminatedProcurementRoundId: 'round-1',
      terminatedById: 'u-2',
      analysisSummary: '项目推进至采购文件阶段，已完成需求确认。',
    };

    const makeReady = (prisma: Record<string, any>) => {
      prisma.projectManagementItem.findUnique.mockResolvedValue({ ...BASE_PROJECT });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u-1', displayName: '张三', username: 'zhang' },
        { id: 'u-2', displayName: '王五', username: 'wang' },
      ]);
      prisma.procurementRound.findUnique.mockResolvedValue({ id: 'round-1', roundNo: 2, projectId: 'proj-1' });
      prisma.projectManagementStage.findMany.mockResolvedValue([{ id: 'st-1' }]);
      prisma.attachment.findMany.mockResolvedValue([{ objectKey: 'a/b.pdf' }, { objectKey: 'c/d.docx' }]);
      prisma.bidProject.findMany.mockResolvedValue([]);
    };

    it('附件的两轨文件逐个交 removeAttachmentFiles；单个失败不阻断（事务已提交）', async () => {
      const { service, prisma } = makeService();
      makeReady(prisma);
      prisma.attachment.findMany.mockResolvedValue([{ objectKey: 'project-management/1.pdf' }, { objectKey: 'project-management/2.pdf' }]);
      const removeFiles = removeAttachmentFiles as jest.Mock;
      removeFiles.mockReset();
      removeFiles.mockResolvedValue(undefined);
      removeFiles.mockRejectedValueOnce(new Error('boom')); // 只有第一件的文件删失败

      await service.deletePermanently('pm-01', USER);

      expect(removeFiles.mock.calls.map((c) => c[0])).toEqual(['project-management/1.pdf', 'project-management/2.pdf']);
      expect(prisma.attachment.deleteMany).toHaveBeenCalledTimes(1);
    });

    it('TERMINATED 直删：写墓碑留痕（快照 + displayName + 轮次号 + recycledAt 恒 null）', async () => {
      const { service, prisma } = makeService();
      makeReady(prisma);
      await service.deletePermanently('pm-01', USER);

      expect(prisma.projectDeletionRecord.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          projectId: 'pm-01',
          title: '已终止的测试项目',
          projectCode: 'TP-2026-01',
          procurementMethod: '公开招标',
          companyId: 'co-1',
          createdById: 'u-1',
          terminatedAt: new Date('2026-10-01'),
          terminationReason: '需求取消',
          terminatedByName: '王五',
          terminatedRoundNo: 2,
          analysisSummary: '项目推进至采购文件阶段，已完成需求确认。',
          recycledAt: null,
          deletedByName: '张三',
        }),
      });
    });

    it('附件行清理覆盖 PMI 直挂 + stage 挂 + 轮次挂三条归属', async () => {
      const { service, prisma } = makeService();
      makeReady(prisma);
      await service.deletePermanently('pm-01', USER);

      expect(prisma.attachment.deleteMany).toHaveBeenCalledWith({
        where: {
          OR: [
            { projectManagementItemId: 'pm-01' },
            { projectManagementStageId: { in: ['st-1'] } },
            { procurementRoundId: 'round-1' },
          ],
        },
      });
    });

    it('连带删除台账轮次 + 无引用父级 Project 行 + 删除 PMI 本体（裁定 #2 + 探针孤儿修复）', async () => {
      const { service, prisma } = makeService();
      makeReady(prisma);
      await service.deletePermanently('pm-01', USER);

      expect(prisma.procurementRound.delete).toHaveBeenCalledWith({ where: { id: 'round-1' } });
      expect(prisma.procurementRound.count).toHaveBeenCalledWith({ where: { projectId: 'proj-1' } });
      expect(prisma.project.delete).toHaveBeenCalledWith({ where: { id: 'proj-1' } });
      expect(prisma.projectManagementItem.delete).toHaveBeenCalledWith({ where: { id: 'pm-01' } });
    });

    it('磁盘文件事务后 best-effort 清理（两轨文件逐件交 removeAttachmentFiles，单件失败不阻断）', async () => {
      const { service, prisma } = makeService();
      makeReady(prisma);
      // 2026-12 审计第 2 处起不再由服务直接 unlink：两轨文件交给 removeAttachmentFiles（unlink 在它里面，
      // 由 attachment-object-store 的用例守）。原意的两点保留：事务提交后逐件清理、清理失败不阻断
      const removeFilesMock = removeAttachmentFiles as unknown as jest.Mock;
      removeFilesMock.mockReset();
      removeFilesMock.mockRejectedValue(new Error('boom')); // 每一件的文件删除都失败
      try {
        await expect(service.deletePermanently('pm-01', USER)).resolves.toEqual({ success: true });

        expect(removeFilesMock.mock.calls.map((c) => c[0])).toEqual(['a/b.pdf', 'c/d.docx']);
      } finally {
        removeFilesMock.mockReset();
      }
    });

    it('无轮次项目不触碰 procurementRound', async () => {
      const { service, prisma } = makeService();
      makeReady(prisma);
      prisma.projectManagementItem.findUnique.mockResolvedValue({
        ...BASE_PROJECT,
        terminatedProcurementRoundId: null, terminatedById: null,
      });
      await service.deletePermanently('pm-01', USER);

      expect(prisma.procurementRound.delete).not.toHaveBeenCalled();
      expect(prisma.project.delete).not.toHaveBeenCalled();
      expect(prisma.projectDeletionRecord.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ terminatedRoundNo: null, terminatedByName: null }),
      });
    });

    it('ACTIVE 项目拒删——引导先终止（裁定 #4：移除只发生在已终止）', async () => {
      const { service, prisma } = makeService();
      makeReady(prisma);
      prisma.projectManagementItem.findUnique.mockResolvedValue({ ...BASE_PROJECT, status: 'ACTIVE' });

      await expect(service.deletePermanently('pm-01', USER)).rejects.toMatchObject({
        response: { message: '进行中项目请先终止后再移除。' },
      });
      expect(prisma.projectManagementItem.delete).not.toHaveBeenCalled();
    });

    it('ARCHIVED 项目拒删——已完成不可移除（裁定 #1 延续）', async () => {
      const { service, prisma } = makeService();
      makeReady(prisma);
      prisma.projectManagementItem.findUnique.mockResolvedValue({ ...BASE_PROJECT, status: 'ARCHIVED' });

      await expect(service.deletePermanently('pm-01', USER)).rejects.toMatchObject({
        response: { message: '已完成项目不可移除。' },
      });
    });

    it('ASIP 已导出禁删（归档移交绝对红线）', async () => {
      const { service, prisma } = makeService();
      makeReady(prisma);
      prisma.projectManagementItem.findUnique.mockResolvedValue({
        ...BASE_PROJECT, archiveExportedAt: new Date('2026-11-01'),
      });

      await expect(service.deletePermanently('pm-01', USER)).rejects.toMatchObject({ status: 409 });
      expect(prisma.projectManagementItem.delete).not.toHaveBeenCalled();
    });

    it('关联投标活动态 → 409 BID_IN_PROGRESS（防御闸）', async () => {
      const { service, prisma } = makeService();
      makeReady(prisma);
      prisma.bidProject.findMany.mockResolvedValue([{ name: '测试投标项目', stage: 'OPENING' }]);

      await expect(service.deletePermanently('pm-01', USER)).rejects.toMatchObject({
        response: { code: 'BID_IN_PROGRESS' },
      });
      expect(prisma.projectManagementItem.delete).not.toHaveBeenCalled();
    });
  });

  describe('listDeletionRecords 可见性与形状（spec 2026-11-12 §4.5）', () => {
    it('staff 仅本人留痕（对齐 list() 口径）', async () => {
      const { service, prisma } = makeService();
      prisma.projectDeletionRecord.findMany.mockResolvedValue([]);

      await service.listDeletionRecords({}, { sub: 'u-1', username: 's', role: 'staff' } as any);

      expect(prisma.projectDeletionRecord.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { createdById: 'u-1' },
      }));
    });

    it('leader/admin 走 companyScope 公司过滤', async () => {
      const { service, prisma } = makeService();
      prisma.projectDeletionRecord.findMany.mockResolvedValue([]);

      await service.listDeletionRecords({}, { sub: 'u-1', username: 'l', role: 'leader' } as any);

      expect(prisma.projectDeletionRecord.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { companyId: { in: ['co-test'] } },
      }));
    });

    it('deletedAt 倒序 + take 200 + Decimal 序列化为 number', async () => {
      const { service, prisma } = makeService();
      prisma.projectDeletionRecord.findMany.mockResolvedValue([
        { id: 'r-1', budgetAmount: null },
        { id: 'r-2', budgetAmount: { toNumber: () => 100, valueOf: () => 100 } as any },
      ]);

      const result = await service.listDeletionRecords({}, { sub: 'u-1', username: 's', role: 'staff' } as any);

      expect(prisma.projectDeletionRecord.findMany).toHaveBeenCalledWith(expect.objectContaining({
        orderBy: { deletedAt: 'desc' },
        take: 200,
      }));
      expect(result[1].budgetAmount).toBe(100);
    });
  });

  describe('updateStage 阶段完成实质校验（P1-12）', () => {
    const completing = { status: 'COMPLETED' } as any;

    it('TENDER_DOCUMENT 完成 + 归档范围必选材料缺失 → 400（DA/T103 前端控制）', async () => {
      const { service, prisma, archiveScope } = makeService();
      prisma.projectManagementStage.findFirst.mockResolvedValue({ id: 'st-1', stageKey: 'TENDER_DOCUMENT', officialTenderAttachmentId: 'att-official' });
      prisma.projectManagementItem.findUnique.mockResolvedValue({
      status: 'ACTIVE', currentStage: 'TENDER_DOCUMENT', stages: [] });
      // 评分标准闸（2026-09-24）先于归档材料闸：本用例聚焦归档闸——BP 已配置放行评分闸
      prisma.bidProject = { findFirst: jest.fn().mockResolvedValue({ id: 'bp-1', evaluationMethod: 'comprehensive' }) };
      archiveScope.checkStageGate.mockResolvedValueOnce(['采购文件']);
      // 2026-09-04 文案优化：错误结构化 { error, code }，按 code 断言（文案不含旧关键词）
      await expect(service.updateStage('pm-01', 'TENDER_DOCUMENT', completing)).rejects.toMatchObject({
        response: { code: 'ARCHIVE_GATE_MISSING' },
      });
    });

    it('SUPPLIER_INVITATION 完成 + 0 邀请回执 → 400', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementStage.findFirst.mockResolvedValue({ id: 'st-1', stageKey: 'SUPPLIER_INVITATION' });
      prisma.projectManagementItem.findUnique.mockResolvedValue({
      status: 'ACTIVE', currentStage: 'SUPPLIER_INVITATION' });
      // 回执核验（2026-10-28 二轮隔离）：本轮 BidProject 未建 → 回退数 PMI id 存量行，仍 0 回执
      prisma.bidProject = { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) };
      prisma.invitationRsvp = { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) };
      await expect(service.updateStage('pm-01', 'SUPPLIER_INVITATION', completing)).rejects.toThrow('发送邀请通知');
    });

    it('SUPPLIER_INVITATION 完成 + 本轮 BP 已建但回执行在 PMI id 空间 → 并集计数放行（2026-11-26 双空间对齐）', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementStage.findFirst.mockResolvedValue({ id: 'st-1', stageKey: 'SUPPLIER_INVITATION' });
      prisma.projectManagementItem.findUnique
        .mockResolvedValueOnce({ status: 'ACTIVE' }) // PMI 可变闸读
        .mockResolvedValueOnce({ status: 'ACTIVE', currentStage: 'SUPPLIER_INVITATION', procurementMethod: '直接采购' }) // updateStage 前置读
        .mockResolvedValue({ id: 'pm-01', status: 'ACTIVE', currentStage: 'CONTRACT', stages: [{ stageKey: 'SUPPLIER_INVITATION', attachments: [] }] }); // refreshProjectAnalysis
      // 本轮 BP 已懒建（bp-1），但存量回执行挂在 PMI id（pm-01）空间——原逻辑只数 BP 名下 → 误拦
      prisma.bidProject = { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue({ id: 'bp-1' }) };
      prisma.invitationRsvp = { findMany: jest.fn().mockResolvedValue([{ supplierId: 'sup-1', status: 'ACCEPTED', respondedAt: new Date() }]) };
      prisma.projectManagementStage.update.mockResolvedValue({});
      prisma.projectManagementStage.findMany.mockResolvedValue([{ stageKey: 'SUPPLIER_INVITATION', stageOrder: 3, status: 'COMPLETED' }]);
      prisma.projectManagementItem.update.mockResolvedValue({});
      prisma.attachment = { count: jest.fn().mockResolvedValue(1) };
      await expect(service.updateStage('pm-01', 'SUPPLIER_INVITATION', completing)).resolves.toBeDefined();
      // 并集断言：回执查询必须同时覆盖 BP 与 PMI 两个 id 空间
      const arg = prisma.invitationRsvp.findMany.mock.calls[0][0];
      expect(arg.where.projectId.in).toEqual(expect.arrayContaining(['bp-1', 'pm-01']));
    });

    it('EXPERT_SELECTION 完成 + BidProject 存在但 0 专家 → 400', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementStage.findFirst.mockResolvedValue({ id: 'st-1', stageKey: 'EXPERT_SELECTION' });
      prisma.projectManagementItem.findUnique.mockResolvedValue({
      status: 'ACTIVE', currentStage: 'EXPERT_SELECTION' });
      prisma.bidProject = { findFirst: jest.fn().mockResolvedValue({ id: 'bp-1' }) };
      prisma.bidExpert = { count: jest.fn().mockResolvedValue(0) };
      await expect(service.updateStage('pm-01', 'EXPERT_SELECTION', completing)).rejects.toThrow('完成专家抽取');
    });

    it('EXPERT_SELECTION 完成 + BidProject 尚未懒创建 → 放行（不拦截）', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementStage.findFirst.mockResolvedValue({ id: 'st-1', stageKey: 'EXPERT_SELECTION' });
      prisma.projectManagementItem.findUnique
        .mockResolvedValueOnce({ status: 'ACTIVE' }) // PMI 可变闸读（2026-10-19）
        .mockResolvedValueOnce({ status: 'ACTIVE', currentStage: 'EXPERT_SELECTION' }) // updateStage 前置读
        .mockResolvedValue({ id: 'pm-01', status: 'ACTIVE', currentStage: 'CONTRACT', stages: [{ stageKey: 'EXPERT_SELECTION', attachments: [] }] }); // refreshProjectAnalysis
      prisma.bidProject = { findFirst: jest.fn().mockResolvedValue(null) };
      prisma.projectManagementStage.update.mockResolvedValue({});
      prisma.projectManagementStage.findMany.mockResolvedValue([{ stageKey: 'EXPERT_SELECTION', stageOrder: 5, status: 'COMPLETED' }]);
      prisma.projectManagementItem.update.mockResolvedValue({});
      prisma.attachment = { count: jest.fn().mockResolvedValue(1) };
      await expect(service.updateStage('pm-01', 'EXPERT_SELECTION', completing)).resolves.toBeDefined();
    });
  });

  describe('ensureBidProject 时间兜底（P0-5）', () => {
    const mockItem = (prisma: Record<string, any>, over: Record<string, unknown>) => {
      prisma.projectManagementItem.findUnique.mockResolvedValue({
      status: 'ACTIVE',
        id: 'pm-01', title: '测试项目', procurementMethod: '谈判采购', budgetAmount: null,
        projectOverview: null, currentRound: 1, ...over,
      });
    };

    it('未填开标时间/立项时间时：deadline 不得落在过去（兜底顺延）', async () => {
      const { service, prisma } = makeService();
      prisma.announcement = { findFirst: jest.fn() };
      prisma.bidProject = { findFirst: jest.fn(), create: jest.fn(), count: jest.fn().mockResolvedValue(0), findUnique: jest.fn().mockResolvedValue(null) };
      mockItem(prisma, { bidOpeningTime: null, initiationDate: null });
      prisma.announcement.findFirst.mockResolvedValue(null);
      prisma.bidProject.findFirst.mockResolvedValue(null);
      prisma.bidProject.create.mockImplementation(({ data }: any) => ({ ...data }));

      const r = await service.ensureBidProject('pm-01');

      expect(new Date(r.deadline).getTime()).toBeGreaterThan(Date.now() - 1000);
      expect(new Date(r.openTime).getTime()).toBeGreaterThan(Date.now() - 1000);
    });

    it('开标时间为陈旧值（48h 前）时：deadline 忠实过期（= 开标 − 间隔常量，10 分钟，不人为续命）', async () => {
      const { service, prisma } = makeService();
      prisma.announcement = { findFirst: jest.fn() };
      prisma.bidProject = { findFirst: jest.fn(), create: jest.fn(), count: jest.fn().mockResolvedValue(0), findUnique: jest.fn().mockResolvedValue(null) };
      const stale = new Date(Date.now() - 48 * 3600 * 1000);
      mockItem(prisma, { bidOpeningTime: stale.toISOString(), initiationDate: null });
      prisma.announcement.findFirst.mockResolvedValue(null);
      prisma.bidProject.findFirst.mockResolvedValue(null);
      prisma.bidProject.create.mockImplementation(({ data }: any) => ({ ...data }));

      const r = await service.ensureBidProject('pm-01');

      // P0-5 口径（2026-09 收紧）：仅「纯兜底」的 openTime 才顺延；真实解析出的历史开标时间
      // 忠实过期——顺延会造成「开标 3/26 / 截止 9/1」倒挂
      expect(Math.abs(new Date(r.deadline).getTime() - (stale.getTime() - BID_DEADLINE_BEFORE_OPENING_MS))).toBeLessThan(5000);
      expect(new Date(r.deadline).getTime()).toBeLessThan(Date.now());
    });

    it('P0-2 收尾：创建后回填 ACCEPTED 回执供应商进候选池（rsvp 早于懒创建的时序洞）', async () => {
      const { service, prisma } = makeService();
      prisma.announcement = { findFirst: jest.fn() };
      prisma.bidProject = { findFirst: jest.fn(), create: jest.fn().mockImplementation(({ data }: any) => ({ ...data })), count: jest.fn().mockResolvedValue(0), findUnique: jest.fn().mockResolvedValue(null) };
      prisma.invitationRsvp = { findMany: jest.fn().mockResolvedValue([{ supplierId: 's1', supplierName: '甲公司' }]) };
      prisma.bidSupplier = { findFirst: jest.fn().mockResolvedValue(null), upsert: jest.fn().mockResolvedValue({}) };
      prisma.supplier = { findUnique: jest.fn().mockResolvedValue({ name: '甲公司' }) };
      mockItem(prisma, { bidOpeningTime: null, initiationDate: null });

      await service.ensureBidProject('pm-01');

      expect(prisma.bidSupplier.upsert).toHaveBeenCalledWith(expect.objectContaining({
        where: { projectId_supplierName: expect.objectContaining({ supplierName: '甲公司' }) },
        create: expect.objectContaining({ supplierId: 's1', supplierName: '甲公司' }),
      }));
    });

    it('136x：同一供应商新旧名两条 ACCEPTED 回执 → 只建一行（先按 supplierId 查重，不按快照名重复 upsert）', async () => {
      const { service, prisma } = makeService();
      prisma.announcement = { findFirst: jest.fn() };
      prisma.bidProject = { findFirst: jest.fn(), create: jest.fn().mockImplementation(({ data }: any) => ({ ...data })), count: jest.fn().mockResolvedValue(0), findUnique: jest.fn().mockResolvedValue(null) };
      // 改名后重邀：两条回执快照名不同、supplierId 相同
      prisma.invitationRsvp = { findMany: jest.fn().mockResolvedValue([
        { supplierId: 's1', supplierName: '甲公司旧名' },
        { supplierId: 's1', supplierName: '甲公司新名' },
      ]) };
      // 第一条查无行→建行；第二条查到本循环刚建的行→跳过
      prisma.bidSupplier = {
        findFirst: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'bs-1' }),
        upsert: jest.fn().mockResolvedValue({}),
      };
      prisma.supplier = { findUnique: jest.fn().mockResolvedValue({ name: '甲公司新名' }) };
      mockItem(prisma, { bidOpeningTime: null, initiationDate: null });

      await service.ensureBidProject('pm-01');

      expect(prisma.bidSupplier.upsert).toHaveBeenCalledTimes(1);
      // 用供应商现名建行，不信任回执快照旧名
      expect(prisma.bidSupplier.upsert).toHaveBeenCalledWith(expect.objectContaining({
        create: expect.objectContaining({ supplierId: 's1', supplierName: '甲公司新名' }),
      }));
    });

    it('未来开标时间时：惰性创建 deadline = openTime − 间隔常量（BID_DEADLINE_BEFORE_OPENING_MS=10 分钟）', async () => {
      const { service, prisma } = makeService();
      prisma.announcement = { findFirst: jest.fn() };
      prisma.bidProject = { findFirst: jest.fn(), create: jest.fn(), count: jest.fn().mockResolvedValue(0), findUnique: jest.fn().mockResolvedValue(null) };
      const future = new Date(Date.now() + 72 * 3600 * 1000);
      mockItem(prisma, { bidOpeningTime: future.toISOString(), initiationDate: null });
      prisma.announcement.findFirst.mockResolvedValue(null);
      prisma.bidProject.findFirst.mockResolvedValue(null);
      prisma.bidProject.create.mockImplementation(({ data }: any) => ({ ...data }));

      const r = await service.ensureBidProject('pm-01');

      expect(Math.abs(new Date(r.deadline).getTime() - (future.getTime() - BID_DEADLINE_BEFORE_OPENING_MS))).toBeLessThan(5000);
    });
  });

  describe('ensureBidProject 国标编码（2026-10-20 缺码事故：懒建路径补齐赋码+存量治愈）', () => {
    const gbMock = () => ({
      allocateProjectCode: jest.fn(),
      allocateProcureCode: jest.fn().mockResolvedValue({ gbProcureCode: '511510000261020004001', gbSectionCode: '511510000261020004001001' }),
      backfillProcureCodeFor: jest.fn().mockResolvedValue({ gbProcureCode: '511510000261020004001', gbSectionCode: '511510000261020004001001' }),
    });

    const setup = (prisma: Record<string, any>, itemOver: Record<string, unknown>) => {
      prisma.projectManagementItem.findUnique.mockResolvedValue({
        status: 'ACTIVE', id: 'pm-01', title: '测试项目', procurementMethod: '竞价采购', budgetAmount: null,
        projectOverview: null, currentRound: 1, bidOpeningTime: null, initiationDate: null, ...itemOver,
      });
    };

    it('创建分支：宿主 PMI 有 18 位基码 → 复用基码分配 21 位采购码并随建项落库', async () => {
      const { service, prisma } = makeService();
      const gb = gbMock();
      (service as any).gbCode = gb;
      prisma.announcement = { findFirst: jest.fn().mockResolvedValue(null) };
      prisma.bidProject = { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockImplementation(({ data }: any) => ({ ...data })), count: jest.fn().mockResolvedValue(0), findUnique: jest.fn().mockResolvedValue(null) };
      setup(prisma, { gbProjectCode: '511510000261020004' });

      await service.ensureBidProject('pm-01');

      expect(gb.allocateProcureCode).toHaveBeenCalledWith('511510000261020004');
      expect(prisma.bidProject.create.mock.calls[0][0].data.gbProcureCode).toBe('511510000261020004001');
      expect(prisma.bidProject.create.mock.calls[0][0].data.gbSectionCode).toBe('511510000261020004001001');
    });

    it('创建分支：分配失败 → 降级不阻塞建项（无码建项，发布闸自愈兜底）', async () => {
      const { service, prisma } = makeService();
      const gb = gbMock();
      gb.allocateProcureCode.mockRejectedValue(new Error('seq overflow'));
      (service as any).gbCode = gb;
      prisma.announcement = { findFirst: jest.fn().mockResolvedValue(null) };
      prisma.bidProject = { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockImplementation(({ data }: any) => ({ ...data })), count: jest.fn().mockResolvedValue(0), findUnique: jest.fn().mockResolvedValue(null) };
      setup(prisma, {});

      await expect(service.ensureBidProject('pm-01')).resolves.toBeDefined();
      expect(prisma.bidProject.create.mock.calls[0][0].data.gbProcureCode).toBeUndefined();
    });

    it('existing 分支：命中无码存量 BP → 现场治愈补码（不重建不换码）', async () => {
      const { service, prisma } = makeService();
      const gb = gbMock();
      (service as any).gbCode = gb;
      prisma.announcement = { findFirst: jest.fn().mockResolvedValue(null) };
      prisma.bidProject = {
        findFirst: jest.fn().mockResolvedValue({ id: 'bp-1', projectCode: 'SWHI-JJ-2026102004', name: '测试项目', stage: 'SUBMIT', procurementMethod: '竞价采购', openTime: new Date(), deadline: new Date(), gbProcureCode: null }),
        create: jest.fn(), count: jest.fn().mockResolvedValue(0), findUnique: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue({}),
      };
      setup(prisma, {});

      const r = await service.ensureBidProject('pm-01');

      expect(gb.backfillProcureCodeFor).toHaveBeenCalledWith({ id: 'bp-1', gbProcureCode: null, projectManagementItemId: 'pm-01' });
      expect(prisma.bidProject.create).not.toHaveBeenCalled(); // 治愈而非重建
      expect(r.id).toBe('bp-1');
    });
  });
  describe('N16-A createItemFromAnnouncement（公告直建补 PMI）', () => {
    it('竞价采购：编号前缀 JJ + 阶段集含 PUBLIC_ANNOUNCEMENT + 前置阶段 COMPLETED + currentStage=BID_EVALUATION', async () => {
      const { service, prisma } = makeService();
      (prisma as any).user = { findUnique: jest.fn().mockResolvedValue({ displayName: '陈晓峰', department: { name: '信息技术部' } }) };
      // 编号含当天日期（服务按日流水生成），断言与 mock 均动态计算，避免跨天跑挂
      const d = new Date();
      const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
      prisma.projectManagementItem.create.mockResolvedValue({ id: 'pm-16', projectCode: `SW-JJ-${ymd}01` });

      const res = await service.createItemFromAnnouncement({} as any, prisma as any, {
        title: '公告直建测试项目', procurementMethod: '竞价采购', budget: 900000, authorId: 'u-1',
      });

      expect(res).toEqual({ id: 'pm-16', projectCode: `SW-JJ-${ymd}01` });
      const createArg = prisma.projectManagementItem.create.mock.calls[0][0].data;
      expect(createArg.title).toBe('公告直建测试项目');
      expect(createArg.procurementMethod).toBe('竞价采购');
      expect(createArg.currentStage).toBe('BID_EVALUATION');
      expect(createArg.status).toBe('ACTIVE');
      expect(createArg.requesterName).toBe('陈晓峰');
      expect(createArg.requesterDepartment).toBe('信息技术部');
      expect(createArg.procurementCategory).toBe('其他');
      expect(String(createArg.projectCode)).toMatch(/^SW-JJ-\d{10}$/);

      const stages = prisma.projectManagementStage.createMany.mock.calls[0][0].data as any[];
      const keys = stages.map((x) => x.stageKey);
      expect(keys).toContain('PUBLIC_ANNOUNCEMENT');
      const completed = new Set(stages.filter((x) => x.status === 'COMPLETED').map((x) => x.stageKey));
      for (const k of ['PROCUREMENT_DEMAND', 'INITIATION', 'TENDER_DOCUMENT', 'PUBLIC_ANNOUNCEMENT', 'SUPPLIER_INVITATION']) {
        if (keys.includes(k)) expect(completed.has(k)).toBe(true);
      }
      expect(completed.has('EXPERT_SELECTION')).toBe(false);
      expect(completed.has('BID_EVALUATION')).toBe(false);
      const orders = stages.map((x) => x.stageOrder);
      expect(orders.every((v, i) => i === 0 || v > orders[i - 1])).toBe(true);
    });

    it('P1-B：BID_EVALUATION 阶段落 IN_PROGRESS（currentStage 指向的阶段必须可操作，否则 :3005 开标确认入口不渲染）', async () => {
      const { service, prisma } = makeService();
      (prisma as any).user = { findUnique: jest.fn().mockResolvedValue(null) };
      prisma.projectManagementItem.create.mockResolvedValue({ id: 'pm-18', projectCode: 'GK-2099010101' });

      await service.createItemFromAnnouncement({} as any, prisma as any, {
        title: '直建入口测试', procurementMethod: '公开招标', budget: null, authorId: null,
      });

      const stages = prisma.projectManagementStage.createMany.mock.calls[0][0].data as any[];
      const bidEval = stages.find((x) => x.stageKey === 'BID_EVALUATION');
      expect(bidEval).toBeDefined();
      expect(bidEval.status).toBe('IN_PROGRESS');
      expect(bidEval.completedAt).toBeNull();
      // 其余非前置阶段仍 NOT_STARTED（EXPERT_SELECTION 不动）
      const expert = stages.find((x) => x.stageKey === 'EXPERT_SELECTION');
      expect(expert?.status).toBe('NOT_STARTED');
      // 公开招标（2026-11-20）：公告型直建——公告公示段在场且补记 COMPLETED
      const notice = stages.find((x) => x.stageKey === 'PUBLIC_ANNOUNCEMENT');
      expect(notice).toBeDefined();
      expect(notice?.status).toBe('COMPLETED');
      expect(notice?.stageName).toBe('招标公告公示');
    });

    it('谈判采购：含 PUBLIC_ANNOUNCEMENT 段并记 COMPLETED（2026-11-20 修正反转向量——公告型直建补记公告段）', async () => {
      const { service, prisma } = makeService();
      (prisma as any).user = { findUnique: jest.fn().mockResolvedValue(null) };
      prisma.projectManagementItem.create.mockResolvedValue({ id: 'pm-17', projectCode: 'TP-2026081701' });

      await service.createItemFromAnnouncement({} as any, prisma as any, {
        title: '谈判公告直建', procurementMethod: '谈判采购', budget: null, authorId: 'u-2',
      });

      const createArg = prisma.projectManagementItem.create.mock.calls[0][0].data;
      expect(createArg.requesterName).toBe('采购中心');
      expect(createArg.requesterDepartment).toBe('采购中心');
      expect(String(createArg.projectCode)).toMatch(/^SW-TP-\d{10}$/);
      const stages = prisma.projectManagementStage.createMany.mock.calls[0][0].data as any[];
      const keys = stages.map((x) => x.stageKey);
      // 公告型方式（谈判/询比/竞价/公开招标）公告直建含公告公示段，且以公告为准补记 COMPLETED；
      // 不带供应商邀请段（公告型不经邀请组织——2026-11-20 随审修正，防幽灵邀请步骤）
      expect(keys).toContain('PUBLIC_ANNOUNCEMENT');
      expect(keys).not.toContain('SUPPLIER_INVITATION');
      const completed = new Set(stages.filter((x) => x.status === 'COMPLETED').map((x) => x.stageKey));
      expect(completed.has('PUBLIC_ANNOUNCEMENT')).toBe(true);
    });
  });

  describe('list 项目可见性（2026-10-10：staff 本人、leader 本公司、admin 全量）', () => {
    it('leader → where 注入本人 companyId（resolveScope 口径），query.companyId 传参忽略', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementItem.findMany.mockResolvedValue([]);

      await service.list({ companyId: 'co-evil' } as never, { sub: 'leader-1', username: 'l', role: 'leader' });

      const where = prisma.projectManagementItem.findMany.mock.calls[0][0].where;
      expect(where.companyId).toEqual({ in: ['co-test'] }); // makeService 的 companyScope mock 固定本人公司（2026-10-14 多选口径：filter 恒 in 子句）
      expect(where.createdById).toBeUndefined();
    });

    describe('companyCounts 公司下拉计数（2026-10-28：同族四个 company-counts 端点中唯一无视野的，收口到与 list 同口径）', () => {
      it('leader → 注入公司视野，分组计数=列表行', async () => {
        const { service, prisma } = makeService();
        prisma.projectManagementItem.groupBy.mockResolvedValue([]);
        await service.companyCounts('ACTIVE', { sub: 'leader-1', username: 'l', role: 'leader' } as never);
        const where = prisma.projectManagementItem.groupBy.mock.calls[0][0].where;
        expect(where.status).toBe('ACTIVE');
        expect(where.companyId).toEqual({ in: ['co-test'] });
      });

      it('staff → 仅本人项目（createdById），不再平台全量分组', async () => {
        const { service, prisma } = makeService();
        prisma.projectManagementItem.groupBy.mockResolvedValue([]);
        await service.companyCounts('ARCHIVED', { sub: 'staff-1', username: 's', role: 'staff' } as never);
        const where = prisma.projectManagementItem.groupBy.mock.calls[0][0].where;
        expect(where.status).toBe('ARCHIVED');
        expect(where.companyId).toBeUndefined();
        expect(where.createdById).toBe('staff-1');
      });

      it('user 缺失（鉴权异常）→ 空集谓词，不泄露全量', async () => {
        const { service, prisma } = makeService();
        prisma.projectManagementItem.groupBy.mockResolvedValue([]);
        await service.companyCounts('ACTIVE');
        expect(prisma.projectManagementItem.groupBy.mock.calls[0][0].where.createdById).toBe('__no_user__');
      });
    });

    it('项目归属库公司隔离（2026-10-27：不同公司归属不互通）——聚合源注入 companyId 过滤', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementItem.findMany.mockResolvedValue([
        { demandProject: '引大济岷工程', demandContractNumber: null, contractNumber: 'HT-1' },
      ]);
      const res = await service.getProjectAttributions({ sub: 'staff-1', username: 's', role: 'staff' });
      const where = prisma.projectManagementItem.findMany.mock.calls[0][0].where;
      expect(where.companyId).toEqual({ in: ['co-test'] }); // 数据库层过滤，非全量算完再减
      expect(where.status).toEqual({ notIn: ['RECYCLED', 'TERMINATED'] }); // 已终止不计数（2026-11-16）
      expect(res).toHaveLength(1);
      expect(res[0]).toMatchObject({ name: '引大济岷工程', contractNumber: 'HT-1', usageCount: 1 });
    });

    it('staff → where.createdById = 本人（个人隔离不变）', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementItem.findMany.mockResolvedValue([]);

      await service.list({}, { sub: 'staff-1', username: 's', role: 'staff' });

      expect(prisma.projectManagementItem.findMany.mock.calls[0][0].where).toMatchObject({
        createdById: 'staff-1',
      });
    });

    it('user=undefined → 永假哨兵，不泄露数据', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementItem.findMany.mockResolvedValue([]);

      await service.list({}, undefined);

      expect(prisma.projectManagementItem.findMany.mock.calls[0][0].where).toMatchObject({
        createdById: '__no_user__',
      });
    });
  });

  describe('list 创建人与终止人只取三列，不整行带出账号（审计 N4-1）', () => {
    const ACCOUNT_COLS = { id: true, displayName: true, username: true };

    it('两个账号关系都按列取，不是整行', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementItem.findMany.mockResolvedValue([]);

      await service.list({}, { sub: 'leader-1', username: 'l', role: 'leader' });

      const { include } = prisma.projectManagementItem.findMany.mock.calls[0][0];
      expect(include.createdBy).toEqual({ select: ACCOUNT_COLS });
      expect(include.terminatedBy).toEqual({ select: ACCOUNT_COLS });
    });

    it('姓名照旧：显示名优先、账号名兜底、没有对应账号时为空（行为不变）', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementItem.findMany.mockResolvedValue([
        {
          id: 'a',
          createdBy: { id: 'u1', displayName: '张三', username: 'zhangsan' },
          terminatedBy: { id: 'u2', displayName: null, username: 'lisi' },
        },
        { id: 'b', createdBy: null, terminatedBy: null },
      ]);

      const rows = await service.list({}, { sub: 'leader-1', username: 'l', role: 'leader' });

      expect(rows.map((r) => [r.createdByName, r.terminatedByName])).toEqual([
        ['张三', 'lisi'],
        [null, null],
      ]);
    });
  });


describe('直接采购「中标单位」收口（2026-10-16：开标评标前恒空）', () => {
  const ZJ_ITEM = 'zj-close-item';

  beforeEach(async () => {
    // 本套件顶部的 jest.mock('node:fs/promises') 是 factory mock（均返回 undefined），
    // 本用例需要真实 /tmp 缓存 IO —— 恢复真实实现
    const realFs = await jest.requireActual('node:fs/promises');
    (readFile as unknown as jest.Mock).mockImplementation(realFs.readFile);
    (writeFile as unknown as jest.Mock).mockImplementation(realFs.writeFile);
    (mkdir as unknown as jest.Mock).mockImplementation(realFs.mkdir);
    const realUnlink = realFs.unlink;
    (globalThis as any).__zjRealUnlink = realUnlink;
    const cachePath = getTenderTextCachePath(ZJ_ITEM);
    await realFs.mkdir('/tmp/project-management-cache', { recursive: true });
    await realFs.writeFile(cachePath, [
      '一、项目概况',
      '本项目采购安全监测设备一批。',
      '拟定供应商：重庆蜀通岩土工程有限公司',
      '二、供应商资格要求',
    ].join('\n'), 'utf8');
  });

  afterEach(async () => {
    try { await ((globalThis as any).__zjRealUnlink as typeof unlink)(getTenderTextCachePath(ZJ_ITEM)); } catch { /* already gone */ }
  });

  it('extractTenderFields（AI提取/自动提取）→ 不提取/不写入 awardedSupplier', async () => {
    const { service, prisma, aiFieldExtract } = makeService();
    // makeService 的 mockReset 会清掉 beforeEach 的恢复——此处重设（extractTenderFields
    // 需真实 readFile 命中 /tmp 缓存、getTenderTextCachePath 需真实 mkdir）
    const realFs = await jest.requireActual('node:fs/promises');
    (readFile as unknown as jest.Mock).mockImplementation(realFs.readFile);
    (mkdir as unknown as jest.Mock).mockImplementation(realFs.mkdir);
    // 2026-12-29 AI 权威化 #8–#10：概况/开标时间恒走统一提取服务——固定提取结果，只考察 awardedSupplier 收口
    jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
      projectOverview: { value: '机器概况', provenance: 'verbatim', quote: '本项目采购安全监测设备一批。' },
      bidOpeningTime: { value: '2027-01-01 09:00', provenance: 'verbatim', quote: '开启时间：2027-01-01 09:00' },
    });
    prisma.projectManagementItem.findUnique.mockResolvedValue({
      status: 'ACTIVE', procurementMethod: '直接采购', awardedSupplier: null });
    prisma.projectManagementItem.update.mockResolvedValue({});

    await service.extractTenderFields(ZJ_ITEM);

    // 字段集里就没有 awardedSupplier——直接采购「拟定供应商」不进提取面（2026-10-16 收口）
    const specNames = (aiFieldExtract.extractFieldsWithAi as jest.Mock).mock.calls[0][1].map((s: { name: string }) => s.name);
    expect(specNames).not.toContain('awardedSupplier');
    const data = prisma.projectManagementItem.update.mock.calls.at(-1)?.[0]?.data ?? {};
    expect(data).not.toHaveProperty('awardedSupplier');
  });

  describe('addStageAttachment 附件统一限制（2026-11-05：500MB+10 扩展白名单）', () => {
    it('拒绝白名单外扩展名（先于任何 prisma 调用）', async () => {
      const { service, prisma } = makeService();
      const bad = {
        originalname: '工具.exe', mimetype: 'application/octet-stream',
        buffer: Buffer.from('x'), size: 1,
      } as Express.Multer.File;
      await expect(service.addStageAttachment('p1', 'TENDER_DOCUMENT', bad))
        .rejects.toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'ATTACHMENT_FILE_TYPE_INVALID' }) }));
      expect(prisma.projectManagementItem.findUnique).not.toHaveBeenCalled();
    });

    it('拒绝超 500MB 文件（2026-11-05 统一上限契约）', async () => {
      const { service } = makeService();
      const big = {
        originalname: '大文件.pdf', mimetype: 'application/pdf',
        buffer: Buffer.alloc(0), size: 500 * 1024 * 1024 + 1,
      } as Express.Multer.File;
      await expect(service.addStageAttachment('p1', 'TENDER_DOCUMENT', big))
        .rejects.toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'ATTACHMENT_FILE_TOO_LARGE' }) }));
    });

    it('100MB+1 已放行（旧 100MB 档废除）——校验通过走到阶段定位', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ACTIVE', currentRound: 1 });
      prisma.projectManagementStage.findFirst.mockResolvedValue(null); // 阶段不存在 → 校验已过
      const mid = {
        originalname: '扫描标书.pdf', mimetype: 'application/pdf',
        buffer: Buffer.alloc(0), size: 100 * 1024 * 1024 + 1,
      } as Express.Multer.File;
      await expect(service.addStageAttachment('p1', 'TENDER_DOCUMENT', mid))
        .rejects.toThrow(/未找到对应的项目阶段/);
    });

    it('放行白名单内文件（走到阶段定位即认为通过校验）', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementItem.findUnique.mockResolvedValue({
      status: 'ACTIVE', currentRound: 1 });
      prisma.projectManagementStage.findFirst.mockResolvedValue(null); // 阶段不存在 → NotFound，校验已过
      const ok = {
        originalname: '回执.zip', mimetype: 'application/zip',
        buffer: Buffer.from('PK'), size: 4,
      } as Express.Multer.File;
      await expect(service.addStageAttachment('p1', 'SUPPLIER_INVITATION', ok))
        .rejects.toThrow(/未找到对应的项目阶段/);
    });
  });
});

describe('checkSupplierChange 核对供应商（2026-12-29 AI 权威化 #13：锚点正则 → 统一提取服务）', () => {
  /** 缓存正文：≥50 字才不走回退下载链 */
  const TEXT = [
    '一、项目概况',
    '本项目采购安全监测设备一批，用于全流域安全监测组网建设，含安装调试。',
    '二、定标结论',
    '经评审，确定本项目拟定供应商为重庆蜀通岩土工程有限公司。',
    '三、供应商资格要求',
    '具备相应资质，详见附件。',
  ].join('\n');

  /** 缓存命中路径：item 已存值 + /tmp 正文缓存可读，返回可用的测试上下文 */
  const setup = (awardedSupplier: string | null) => {
    const ctx = makeService();
    ctx.prisma.projectManagementItem.findUnique.mockResolvedValue({ awardedSupplier });
    // getTenderTextCachePath 里 mkdir(...).catch(...)：mockReset 后回 undefined 会炸，给回一个 Promise
    ctx.mkdirMock.mockResolvedValue(undefined);
    ctx.readFileMock.mockResolvedValueOnce(TEXT);
    return ctx;
  };

  /** 2026-12-30 终审 I-1 改写后的要点（照终审报告里真模型验过的写法，逐字） */
  const HINT = '采购文件正本里写明的本项目供应商单位全称：直接采购、谈判采购的采购邀请致送单位，「合格的供应商」「拟定供应商」「拟成交供应商」条款里的单位；招标类文件里的中标（成交）供应商。照原文、不简称；正文没有写明任何供应商单位名称时填 null';

  it('提取走统一提取服务：单字段规格照裁定（name/type/label/hint 逐字）、上下文「采购文件正本，核对供应商是否变更」、不另传超时（默认 60 秒档）', async () => {
    const { service, aiFieldExtract } = setup('重庆蜀通岩土工程有限公司');
    const extract = jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
      awardedSupplier: { value: '重庆蜀通岩土工程有限公司', provenance: 'verbatim', quote: '拟定供应商为重庆蜀通岩土工程有限公司' },
    });

    await service.checkSupplierChange('item-1');

    expect(extract).toHaveBeenCalledTimes(1);
    const [text, specs, opts] = (extract as jest.Mock).mock.calls[0];
    expect(text).toBe(TEXT);
    expect(specs).toEqual([{
      name: 'awardedSupplier',
      type: 'string',
      label: '中标人',
      hint: HINT,
    }]);
    expect(opts).toEqual({ context: '采购文件正本，核对供应商是否变更' });
  });

  it('要点不再把只点名一家的文书整体否掉（终审 I-1）：直接采购的采购邀请致送单位、「合格的供应商」条款里的单位要取，招标类取中标（成交）供应商，全文不点名供应商才填 null', async () => {
    const { service, aiFieldExtract } = setup('甲公司');
    const extract = jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
      awardedSupplier: { value: '甲公司', provenance: 'verbatim', quote: '拟定供应商为甲公司' },
    });

    await service.checkSupplierChange('item-1');

    const hint = String(((extract as jest.Mock).mock.calls[0][1] as { hint?: string }[])[0].hint);
    // 这个核对只读采购文件主文件：直接采购的谈判文件全文只点名一家（采购邀请的抬头、「合格的供应商」条款），那一家的写法要点里要认得
    expect(hint).toContain('直接采购');
    expect(hint).toContain('采购邀请致送单位');
    expect(hint).toContain('「合格的供应商」');
    expect(hint).toContain('中标（成交）供应商');
    expect(hint).toMatch(/没有写明任何供应商单位名称时填 null$/);
    // 「只提到一两家的文书不算」那句是误杀的根因——来件不会是澄清函、邀请名单，真模型却照它把直接采购文书判成
    // 「不算中标结果」（终审实测 9/9 未取到，旧正则对同一份样本取得到）。不许写回来
    expect(hint).not.toMatch(/一两家|澄清函|邀请名单|不算/);
  });

  it('verbatim 取到值：changed 判定照旧（压空白比对，归一后同名=未变更），provenance 与 quote 随响应透出', async () => {
    const { service, aiFieldExtract } = setup('重庆蜀通 岩土工程有限公司'); // 已存值带空白
    jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
      awardedSupplier: { value: '重庆蜀通岩土工程有限公司', provenance: 'verbatim', quote: '拟定供应商为重庆蜀通岩土工程有限公司' },
    });

    const r = await service.checkSupplierChange('item-1');

    expect(r.current).toBe('重庆蜀通 岩土工程有限公司');
    expect(r.extracted).toBe('重庆蜀通岩土工程有限公司');
    expect(r.changed).toBe(false);
    expect(r.reason).toBeNull();
    expect(r.provenance).toBe('verbatim');
    expect(r.quote).toBe('拟定供应商为重庆蜀通岩土工程有限公司');
    expect(r.note).toBeUndefined();
  });

  it('取到的供应商与已存值不同：changed 为 true', async () => {
    const { service, aiFieldExtract } = setup('四川水发建设有限公司');
    jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
      awardedSupplier: { value: '重庆蜀通岩土工程有限公司', provenance: 'verbatim', quote: '拟定供应商为重庆蜀通岩土工程有限公司' },
    });

    const r = await service.checkSupplierChange('item-1');

    expect(r.extracted).toBe('重庆蜀通岩土工程有限公司');
    expect(r.changed).toBe(true);
    expect(r.reason).toBeNull();
  });

  it('normalized 带注：note 透出（quote/note 给了才带）', async () => {
    const { service, aiFieldExtract } = setup('甲');
    jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
      awardedSupplier: { value: '甲公司', provenance: 'normalized', note: '原文分行，接成一行' },
    });

    const r = await service.checkSupplierChange('item-1');

    expect(r.provenance).toBe('normalized');
    expect(r.note).toBe('原文分行，接成一行');
    expect(r.quote).toBeUndefined();
  });

  it('项目未存供应商（current 空）：changed 恒 false（判定逻辑原样），提取值与出处照常返回', async () => {
    const { service, aiFieldExtract } = setup(null);
    jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
      awardedSupplier: { value: '重庆蜀通岩土工程有限公司', provenance: 'verbatim', quote: '拟定供应商为重庆蜀通岩土工程有限公司' },
    });

    const r = await service.checkSupplierChange('item-1');

    expect(r.current).toBe('');
    expect(r.extracted).toBe('重庆蜀通岩土工程有限公司');
    expect(r.changed).toBe(false);
    expect(r.provenance).toBe('verbatim');
  });

  it('quote 截 500、note 截 300（与出处留痕同一把尺）', async () => {
    const { service, aiFieldExtract } = setup('甲');
    const long = (n: number) => '长'.repeat(n);
    jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
      awardedSupplier: { value: '甲公司', provenance: 'inferred', quote: long(600), note: long(350) },
    });

    const r = await service.checkSupplierChange('item-1');

    expect(r.quote).toBe(long(500));
    expect(r.note).toBe(long(300));
  });

  it('AI 未取到（none）：extracted null、reason 文案原样、不带 provenance/quote/note 键', async () => {
    const { service, aiFieldExtract } = setup('重庆蜀通岩土工程有限公司');
    jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
      awardedSupplier: { value: null, provenance: 'none' },
    });

    const r = await service.checkSupplierChange('item-1');

    // toStrictEqual：键一个不多、一个不少——早退与未取到都不该带出处键
    expect(r).toStrictEqual({
      current: '重庆蜀通岩土工程有限公司',
      extracted: null,
      changed: false,
      reason: '未能从采购文件中提取到供应商名称——若刚在采购文件编写中修改了供应商，请重新导出并上传采购文件后再核对',
    });
  });

  it('未找到采购文件主文件：原样早退「未找到采购文件」，不调模型', async () => {
    const { service, prisma, aiFieldExtract, readFileMock, mkdirMock } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ awardedSupplier: '甲公司' });
    mkdirMock.mockResolvedValue(undefined);
    readFileMock.mockRejectedValue(new Error('no cache'));
    prisma.projectManagementStage.findFirst.mockResolvedValue({ attachments: [{ fileName: '其他说明.txt' }] });
    const extract = jest.spyOn(aiFieldExtract, 'extractFieldsWithAi');

    const r = await service.checkSupplierChange('item-1');

    expect(r).toEqual({ current: '甲公司', extracted: null, changed: false, reason: '未找到采购文件' });
    expect(extract).not.toHaveBeenCalled();
  });

  it('采购文件解析失败：原样早退「采购文件解析失败」，不调模型', async () => {
    const { service, prisma, aiFieldExtract, readFileMock, mkdirMock } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ awardedSupplier: '甲公司' });
    mkdirMock.mockResolvedValue(undefined);
    readFileMock.mockRejectedValue(new Error('no cache'));
    // 有采购文件主文件，但本地与对象存储都取不到正文（readAttachmentBuffer 默认桩回 undefined）
    prisma.projectManagementStage.findFirst.mockResolvedValue({
      attachments: [{ fileName: '采购文件.docx', mimeType: 'application/msword', objectKey: 'project-management/item-1/采购文件.docx' }],
    });
    const extract = jest.spyOn(aiFieldExtract, 'extractFieldsWithAi');

    const r = await service.checkSupplierChange('item-1');

    expect(r).toEqual({ current: '甲公司', extracted: null, changed: false, reason: '采购文件解析失败' });
    expect(extract).not.toHaveBeenCalled();
  });
});

describe('reproc 流标重启（2026-10-23 统一流 spec）', () => {
  const mkStage = (id: string, key: string, name: string, order: number, status: string) => ({
    id, stageKey: key, stageName: name, stageOrder: order, round: 1,
    status, completedAt: status === 'COMPLETED' ? new Date('2026-10-01') : null, note: null,
  });
  const STAGES_R1 = [
    mkStage('st-demand', 'PROCUREMENT_DEMAND', '采购需求', 1, 'COMPLETED'),
    mkStage('st-init', 'INITIATION', '采购立项', 2, 'COMPLETED'),
    mkStage('st-doc', 'TENDER_DOCUMENT', '采购文件', 3, 'COMPLETED'),
    mkStage('st-ann', 'PUBLIC_ANNOUNCEMENT', '采购公告公示', 4, 'COMPLETED'),
    mkStage('st-expert', 'EXPERT_SELECTION', '专家选取', 5, 'COMPLETED'),
    mkStage('st-bid', 'BID_EVALUATION', '开标评标', 6, 'IN_PROGRESS'),
    mkStage('st-award', 'AWARD_DECISION', '定标', 7, 'NOT_STARTED'),
    mkStage('st-contract', 'CONTRACT', '合同', 8, 'NOT_STARTED'),
  ];
  const ITEM_BASE = {
    id: 'pm-1', projectCode: 'SWHI-TP-2026102301', procurementMethod: '询比采购',
    currentRound: 1, status: 'ACTIVE',
    requesterName: '魏雪', requesterDepartment: '人力资源部', title: '2026年教育培训服务',
    procurementCategory: '其他', budgetAmount: 484000, projectReason: '续约',
    supplierRequirements: '有培训资质', initiationDate: new Date('2026-03-04T00:00:00'),
    procurementOrganizationForm: '自行招标', isAnnualBudget: true,
  };
  const BP_ABORTED = { stage: 'ABORTED', riskNote: '流标（询比采购，投标供应商 1 家）' };

  it('起点=采购文件、方式不变：删当前轮尾部、按模板截取插第 2 轮、指针指起点', async () => {
    const { service, prisma } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ ...ITEM_BASE, stages: STAGES_R1 });
    prisma.bidProject.findFirst.mockResolvedValue(BP_ABORTED);

    const res = await service.reproc('pm-1', { startStageKey: 'TENDER_DOCUMENT' });

    expect(res).toEqual({ round: 2, inserted: 6 }); // 询比模板 TENDER_DOCUMENT→CONTRACT 共 6 段
    expect(prisma.projectManagementStage.updateMany).toHaveBeenCalledWith({
      where: { projectManagementItemId: 'pm-1', round: 1, stageKey: 'BID_EVALUATION' },
      data: { status: 'COMPLETED', note: '已流标（重新采购）' },
    });
    expect(prisma.projectManagementStage.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['st-award', 'st-contract'] } },
    });
    const created = prisma.projectManagementStage.createMany.mock.calls[0][0].data;
    expect(created.map((s: any) => s.stageKey)).toEqual([
      'TENDER_DOCUMENT', 'PUBLIC_ANNOUNCEMENT', 'EXPERT_SELECTION', 'BID_EVALUATION', 'AWARD_DECISION', 'CONTRACT',
    ]);
    expect(created[0].status).toBe('IN_PROGRESS');
    expect(created.slice(1).every((s: any) => s.status === 'NOT_STARTED')).toBe(true);
    expect(created.every((s: any) => s.round === 2)).toBe(true);
    expect(created[0].stageOrder).toBe(7); // 删尾后接剩余末尾
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith({
      where: { id: 'pm-1' },
      data: expect.objectContaining({ currentStage: 'TENDER_DOCUMENT', currentRound: 2 }),
    });
    expect(prisma.projectManagementItem.update.mock.calls[0][0].data.procurementMethod).toBeUndefined();
  });

  it('方式变更（询比→谈判）+ 起点=采购需求：新轮按谈判模板全段、PMI 方式更新', async () => {
    const { service, prisma } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ ...ITEM_BASE, stages: STAGES_R1 });
    prisma.bidProject.findFirst.mockResolvedValue(BP_ABORTED);

    await service.reproc('pm-1', { startStageKey: 'PROCUREMENT_DEMAND', procurementMethod: '谈判采购' });

    const created = prisma.projectManagementStage.createMany.mock.calls[0][0].data;
    expect(created.map((s: any) => s.stageKey)).toEqual([
      'PROCUREMENT_DEMAND', 'INITIATION', 'TENDER_DOCUMENT', 'PUBLIC_ANNOUNCEMENT', 'EXPERT_SELECTION', 'BID_EVALUATION', 'AWARD_DECISION', 'CONTRACT',
    ]);
    expect(prisma.projectManagementItem.update.mock.calls[0][0].data).toEqual(
      expect.objectContaining({ procurementMethod: '谈判采购', currentStage: 'PROCUREMENT_DEMAND', currentRound: 2 }),
    );
  });

  it('basicInfo 仅落差异字段', async () => {
    const { service, prisma } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ ...ITEM_BASE, stages: STAGES_R1 });
    prisma.bidProject.findFirst.mockResolvedValue(BP_ABORTED);

    await service.reproc('pm-1', {
      startStageKey: 'TENDER_DOCUMENT',
      basicInfo: { supplierRequirements: '具备一级资质且近三年无失信记录', title: ITEM_BASE.title } as any,
    });

    const data = prisma.projectManagementItem.update.mock.calls[0][0].data;
    expect(data.supplierRequirements).toBe('具备一级资质且近三年无失信记录');
    expect(data).not.toHaveProperty('title');
    expect(data).not.toHaveProperty('requesterName');
  });

  it('当前轮尾部阶段挂有附件 → 409 TAIL_HAS_ATTACHMENTS 且零写入', async () => {
    const { service, prisma } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ ...ITEM_BASE, stages: STAGES_R1 });
    prisma.bidProject.findFirst.mockResolvedValue(BP_ABORTED);
    prisma.projectManagementStage.findMany.mockResolvedValue([
      { stageName: '定标', attachments: [{ id: 'a1' }] },
    ]);

    await expect(service.reproc('pm-1', { startStageKey: 'TENDER_DOCUMENT' }))
      .rejects.toMatchObject({ status: 409, response: { code: 'TAIL_HAS_ATTACHMENTS' } });
    expect(prisma.projectManagementStage.deleteMany).not.toHaveBeenCalled();
    expect(prisma.projectManagementStage.createMany).not.toHaveBeenCalled();
  });

  it('当前轮 BidProject 未流标 → 409 BID_NOT_ABORTED', async () => {
    const { service, prisma } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ ...ITEM_BASE, stages: STAGES_R1 });
    prisma.bidProject.findFirst.mockResolvedValue({ stage: 'EVALUATING', riskNote: null });

    await expect(service.reproc('pm-1', { startStageKey: 'TENDER_DOCUMENT' }))
      .rejects.toMatchObject({ status: 409, response: { code: 'BID_NOT_ABORTED' } });
  });

  it('开标归档流标（ARCHIVED + riskNote 流标前缀）放行重启', async () => {
    const { service, prisma } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ ...ITEM_BASE, stages: STAGES_R1 });
    prisma.bidProject.findFirst.mockResolvedValue({ stage: 'ARCHIVED', riskNote: '流标（询比采购…' });

    const res = await service.reproc('pm-1', { startStageKey: 'TENDER_DOCUMENT' });
    expect(res.round).toBe(2);
  });

  it('最新轮未推进 → 400 REPROC_ALREADY_PENDING（幂等闸保留）', async () => {
    const { service, prisma } = makeService();
    const stages = [
      ...STAGES_R1.map((s) => ({ ...s, status: 'COMPLETED', completedAt: new Date('2026-10-01'), round: 1 })),
      { ...mkStage('r2-doc', 'TENDER_DOCUMENT', '采购文件', 9, 'IN_PROGRESS'), round: 2, completedAt: null },
      { ...mkStage('r2-ann', 'PUBLIC_ANNOUNCEMENT', '采购公告公示', 10, 'NOT_STARTED'), round: 2 },
    ];
    prisma.projectManagementItem.findUnique.mockResolvedValue({ ...ITEM_BASE, currentRound: 2, stages });
    prisma.bidProject.findFirst.mockResolvedValue(BP_ABORTED);

    await expect(service.reproc('pm-1', { startStageKey: 'TENDER_DOCUMENT' }))
      .rejects.toMatchObject({ status: 400, response: { code: 'REPROC_ALREADY_PENDING' } });
  });

  it('历史死锁自愈：无 BidProject 的 NOT_STARTED 卡死轮 → 激活而非 409', async () => {
    const { service, prisma } = makeService();
    const stages = [
      ...STAGES_R1.map((s) => ({ ...s, status: 'COMPLETED', completedAt: new Date('2026-10-01'), round: 1 })),
      { ...mkStage('r2-doc', 'TENDER_DOCUMENT', '采购文件', 9, 'NOT_STARTED'), round: 2 },
    ];
    prisma.projectManagementItem.findUnique.mockResolvedValue({ ...ITEM_BASE, currentRound: 2, stages });
    prisma.bidProject.findFirst.mockResolvedValue(null); // 卡死轮从未建 BidProject

    const res = await service.reproc('pm-1', { startStageKey: 'TENDER_DOCUMENT' });

    expect(res).toEqual({ round: 2, inserted: 0, activated: true });
    expect(prisma.projectManagementStage.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'r2-doc' }, data: { status: 'IN_PROGRESS' } }),
    );
  });

  it('重开已完成旧轮阶段 → 409 PAST_ROUND_READONLY（旧轮只读服务端闸，流标 ABORTED 轮也拦）', async () => {
    const { service, prisma } = makeService();
    // 再次采购后指针在第 2 轮；round-1 开标评标已流标终态（ABORTED 轮穿不过开标锁，须本闸兜底）
    prisma.projectManagementStage.findFirst.mockResolvedValue({
      id: 'st-init', stageKey: 'INITIATION', stageName: '采购立项', stageOrder: 2, round: 1,
      status: 'COMPLETED', completedAt: new Date('2026-10-01'), note: null,
    });
    prisma.projectManagementItem.findUnique.mockResolvedValue({ ...ITEM_BASE, currentRound: 2 });

    await expect(service.reopenStage('pm-1', 'INITIATION', 1))
      .rejects.toMatchObject({ status: 409, response: { code: 'PAST_ROUND_READONLY' } });
    // 零写入：不回拨指针、不重置新轮
    expect(prisma.projectManagementStage.update).not.toHaveBeenCalled();
    expect(prisma.projectManagementStage.updateMany).not.toHaveBeenCalled();
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
  });

  it('updateStage 带旧轮 round → 409 PAST_ROUND_READONLY（补录通道只对当前轮开放）', async () => {
    const { service, prisma } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({
      ...ITEM_BASE, currentRound: 2, currentStage: 'TENDER_DOCUMENT',
    });
    prisma.projectManagementStage.findFirst.mockResolvedValue({
      id: 'st-init', stageKey: 'INITIATION', stageName: '采购立项', stageOrder: 2, round: 1,
      status: 'COMPLETED', completedAt: new Date('2026-10-01'), note: null,
    });

    await expect(service.updateStage('pm-1', 'INITIATION', { status: 'COMPLETED', round: 1 }))
      .rejects.toMatchObject({ status: 409, response: { code: 'PAST_ROUND_READONLY' } });
    expect(prisma.projectManagementStage.update).not.toHaveBeenCalled();
  });
});

describe('跳过建项待补充（2026-11-09 用户裁定）', () => {
  it('跳过建项：需求/立项保持未开始，当前阶段为采购文件', async () => {
    const { service, prisma } = makeService();
    prisma.department.upsert.mockResolvedValue({ id: 'dept-01', name: '采购中心' });
    prisma.projectManagementItem.create.mockResolvedValue({
      id: 'pm-skip', title: '跳过建项', currentStage: 'TENDER_DOCUMENT', status: 'ACTIVE',
    });
    prisma.projectManagementStage.createMany.mockResolvedValue({ count: 8 });

    await service.createFromInitiation({
      requesterName: '张三',
      requesterDepartment: '采购中心',
      procurementTitle: '跳过建项',
      procurementMethod: '询比采购',
      procurementCategory: '货物',
      procurementOrganizationForm: '自行招标',
      budgetAmount: 10,
      isAnnualBudget: false,
      hasProcurementDemand: false,
      projectReason: '测试',
      supplierRequirements: '无',
    });

    // 指针越过需求/立项，落在询比模板 INITIATION 后第一个非锁定阶段
    expect(prisma.projectManagementItem.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ currentStage: 'TENDER_DOCUMENT' }) }),
    );
    const rows = prisma.projectManagementStage.createMany.mock.calls[0][0].data as Array<{
      stageKey: string; status: string;
    }>;
    const byKey = Object.fromEntries(rows.map((r) => [r.stageKey, r.status]));
    expect(byKey['PROCUREMENT_DEMAND']).toBe('NOT_STARTED'); // 待补充形态：未完成被越过
    expect(byKey['INITIATION']).toBe('NOT_STARTED');
    expect(byKey['TENDER_DOCUMENT']).toBe('IN_PROGRESS'); // 指针阶段照常进行中
  });

  it('importedAt 只经专用导入口派生（2026-12-13 评审跟进）：普通 create 不认请求体自报、opts 才打标记', async () => {
    const { service, prisma } = makeService();
    prisma.department.upsert.mockResolvedValue({ id: 'dept-01', name: '采购中心' });
    prisma.projectManagementItem.create.mockResolvedValue({ id: 'pm-x', title: 't', currentStage: 'INITIATION', status: 'ACTIVE' });
    prisma.projectManagementStage.createMany.mockResolvedValue({ count: 8 });
    const base = {
      requesterName: '张三',
      requesterDepartment: '采购中心',
      procurementTitle: '标记派生',
      procurementMethod: '询比采购',
      procurementCategory: '货物',
      procurementOrganizationForm: '自行招标',
      budgetAmount: 10,
      isAnnualBudget: false,
      hasProcurementDemand: false,
      projectReason: '测试',
      supplierRequirements: '无',
    };

    // 旧客户端把 isHistoricalImport 塞进请求体：DTO 已删该字段，运行时多余键被忽略——不打标记
    await service.createFromInitiation({ ...base, isHistoricalImport: true } as never, {}, 'u-1');
    expect(prisma.projectManagementItem.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ importedAt: null }) }),
    );

    // 专用导入口（POST /project-management/import）走 opts —— 服务端派生标记
    await service.createFromInitiation(base, {}, 'u-1', { historicalImport: true });
    const importedAt = (prisma.projectManagementItem.create.mock.calls.at(-1)![0] as { data: { importedAt: unknown } }).data.importedAt;
    expect(importedAt).toBeInstanceOf(Date);
  });

  it('补录完成采购需求：仅更新完成状态，不推进项目', async () => {
    const { service, prisma, aiService } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({
      id: 'pm-1', status: 'ACTIVE', currentRound: 1, currentStage: 'TENDER_DOCUMENT', stages: [],
    });
    prisma.projectManagementStage.findFirst
      .mockResolvedValueOnce({
        id: 'st-demand', stageKey: 'PROCUREMENT_DEMAND', stageName: '采购需求',
        stageOrder: 1, round: 1, status: 'NOT_STARTED', note: null,
      })
      .mockResolvedValueOnce({ stageKey: 'TENDER_DOCUMENT', stageOrder: 3 }); // 当前指针行（序比较）
    prisma.projectManagementStage.update.mockResolvedValue({ id: 'st-demand', status: 'COMPLETED' });
    prisma.projectManagementStage.findMany.mockResolvedValue([]); // 推进块空表兜底
    aiService.analyzeProjectDetail.mockResolvedValue({ summary: { stageMatch: '项目简报', contentSummary: '无' }, fileAnalyses: [] });

    const updated = await service.updateStage('pm-1', 'PROCUREMENT_DEMAND', { status: 'COMPLETED' });

    expect(updated.status).toBe('COMPLETED');
    expect(prisma.projectManagementStage.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'st-demand' }, data: expect.objectContaining({ status: 'COMPLETED' }) }),
    );
    // 补录只更新本阶段状态，不产生任何推进
    expect(prisma.projectManagementStage.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'IN_PROGRESS' }) }),
    );
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ currentStage: expect.anything() }) }),
    );
  });
});

describe('多文件建项（2026-11-11 用户裁定：需求/立项多文件上传识别）', () => {
  // 2026-12 审计第 2 处：建项目只认解析入口登记的记录 id，文件名、键、类型、大小、上传人都取行内值
  const mkAtt = (id: string) => ({ attachmentId: id });

  function mockCreatePath(prisma: any) {
    prisma.department.upsert.mockResolvedValue({ id: 'dept-01', name: '采购中心' });
    prisma.projectManagementItem.create.mockResolvedValue({ id: 'pm-m', title: '多文件', currentStage: 'TENDER_DOCUMENT', status: 'ACTIVE' });
    prisma.projectManagementStage.createMany.mockResolvedValue({ count: 8 });
    prisma.projectManagementStage.findFirst.mockImplementation(({ where }: any) =>
      Promise.resolve(where.stageKey ? { id: `st-${where.stageKey}`, stageKey: where.stageKey } : undefined),
    );
    prisma.attachment.updateMany.mockResolvedValue({ count: 1 });
  }

  it('多附件建项：全部附件逐份挂到对应阶段，双表完成、指针越过', async () => {
    const { service, prisma } = makeService();
    mockCreatePath(prisma);

    await service.createFromInitiation({
      requesterName: '张三', requesterDepartment: '采购中心', procurementTitle: '多文件建项',
      procurementMethod: '询比采购', procurementCategory: '货物', procurementOrganizationForm: '自行招标',
      budgetAmount: 10, isAnnualBudget: false, hasProcurementDemand: true,
      projectReason: '测试', supplierRequirements: '无',
      demandAttachments: [mkAtt('stg-d1'), mkAtt('stg-d2')],
      initiationAttachments: [mkAtt('stg-i1')],
    } as never, {}, 'u-1');

    expect(prisma.attachment.createMany).not.toHaveBeenCalled();
    expect(prisma.attachment.updateMany).toHaveBeenCalledTimes(3);
    expect(prisma.attachment.updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: 'stg-d1', uploadedById: 'u-1', projectManagementItemId: null, projectManagementStageId: null },
      data: { projectManagementItemId: 'pm-m', projectManagementStageId: 'st-PROCUREMENT_DEMAND' },
    });
    expect(prisma.attachment.updateMany).toHaveBeenNthCalledWith(2, expect.objectContaining({ where: expect.objectContaining({ id: 'stg-d2' }) }));
    expect(prisma.attachment.updateMany).toHaveBeenNthCalledWith(3, {
      where: { id: 'stg-i1', uploadedById: 'u-1', projectManagementItemId: null, projectManagementStageId: null },
      data: { projectManagementItemId: 'pm-m', projectManagementStageId: 'st-INITIATION' },
    });
    // 双表模式：需求/立项均已完成，指针越过到采购文件
    const rows = prisma.projectManagementStage.createMany.mock.calls[0][0].data as Array<{ stageKey: string; status: string }>;
    const byKey = Object.fromEntries(rows.map((r) => [r.stageKey, r.status]));
    expect(byKey['PROCUREMENT_DEMAND']).toBe('COMPLETED');
    expect(byKey['INITIATION']).toBe('COMPLETED');
    expect(prisma.projectManagementItem.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ currentStage: 'TENDER_DOCUMENT' }) }),
    );
  });

  it('向后兼容：单数附件字段仍生效（数组未传时回退单件）', async () => {
    const { service, prisma } = makeService();
    mockCreatePath(prisma);

    await service.createFromInitiation({
      requesterName: '张三', requesterDepartment: '采购中心', procurementTitle: '单件兼容',
      procurementMethod: '询比采购', procurementCategory: '货物', procurementOrganizationForm: '自行招标',
      budgetAmount: 10, isAnnualBudget: false, hasProcurementDemand: true,
      projectReason: '测试', supplierRequirements: '无',
      demandAttachment: mkAtt('stg-d1'),
    } as never, {}, 'u-1');

    // 仅有需求件（单数字段）：只认领这一条；需求完成、立项进行中为当前阶段
    expect(prisma.attachment.createMany).not.toHaveBeenCalled();
    expect(prisma.attachment.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.attachment.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 'stg-d1' }) }));
    const rows = prisma.projectManagementStage.createMany.mock.calls[0][0].data as Array<{ stageKey: string; status: string }>;
    const byKey = Object.fromEntries(rows.map((r) => [r.stageKey, r.status]));
    expect(byKey['PROCUREMENT_DEMAND']).toBe('COMPLETED');
    expect(byKey['INITIATION']).toBe('IN_PROGRESS');
    expect(prisma.projectManagementItem.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ currentStage: 'INITIATION' }) }),
    );
  });
});

describe('listBidProjectRefs 公告闸字段（2026-10-23 统一流）', () => {
  it('FAILED_BID_NOTICE 按轮归属：早于该轮 BidProject 创建的公告不算该轮', async () => {
    const { service, prisma } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ projectCode: 'SWHI-TP-2026102301' });
    prisma.bidProject.findMany.mockResolvedValue([
      { id: 'bp-1', round: 1, projectCode: 'BID-1', name: 'A', stage: 'ABORTED', procurementMethod: '询比采购', evaluationMethod: 'COMPREHENSIVE', openTime: null, deadline: null, createdAt: new Date('2026-10-01') },
      { id: 'bp-2', round: 2, projectCode: 'BID-2', name: 'A', stage: 'EVALUATING', procurementMethod: '询比采购', evaluationMethod: 'COMPREHENSIVE', openTime: null, deadline: null, createdAt: new Date('2026-10-15') },
    ]);
    prisma.announcement.findMany.mockResolvedValue([
      { relatedProjectCode: 'SWHI-TP-2026102301', publishDate: new Date('2026-10-05') },
    ]);

    const refs = await service.listBidProjectRefs('pm-1');

    expect(refs.find((r: any) => r.round === 1)!.failedBidNoticePublished).toBe(true);
    expect(refs.find((r: any) => r.round === 2)!.failedBidNoticePublished).toBe(false);
  });

  it('DRAFT 草稿不算已发布：公告闸只认 PUBLISHED/ARCHIVED/OFFLINE（终审修复）', async () => {
    const { service, prisma } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ projectCode: 'SWHI-TP-2026102301' });
    prisma.bidProject.findMany.mockResolvedValue([
      { id: 'bp-1', round: 1, projectCode: 'BID-1', name: 'A', stage: 'ABORTED', procurementMethod: '询比采购', evaluationMethod: 'COMPREHENSIVE', openTime: null, deadline: null, createdAt: new Date('2026-10-01') },
      { id: 'bp-2', round: 2, projectCode: 'BID-2', name: 'A', stage: 'EVALUATING', procurementMethod: '询比采购', evaluationMethod: 'COMPREHENSIVE', openTime: null, deadline: null, createdAt: new Date('2026-10-15') },
    ]);
    // round-1 仅有 DRAFT 草稿（信息发布中心存稿 publishDate 缺省 now ≥ 该轮创建）；
    // round-2 有真发布的 PUBLISHED。mock 按 where.status.in 模拟 DB 过滤
    prisma.announcement.findMany.mockImplementation((args?: { where?: { status?: { in?: string[] } } }) => {
      const rows = [
        { relatedProjectCode: 'BID-1', publishDate: new Date('2026-10-05'), status: 'DRAFT' },
        { relatedProjectCode: 'BID-2', publishDate: new Date('2026-10-20'), status: 'PUBLISHED' },
      ];
      const allowed = args?.where?.status?.in ?? [];
      return Promise.resolve(rows.filter((r) => allowed.includes(r.status)));
    });

    const refs = await service.listBidProjectRefs('pm-1');

    // where 契约：只查「已发布过」状态集（HIDDEN=回收站任意态可入，不算）
    expect(prisma.announcement.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: { in: ['PUBLISHED', 'ARCHIVED', 'OFFLINE'] } }),
    }));
    expect(refs.find((r: any) => r.round === 1)!.failedBidNoticePublished).toBe(false); // 草稿不翻闸
    expect(refs.find((r: any) => r.round === 2)!.failedBidNoticePublished).toBe(true);
  });

  it('待发定时草稿 → failedBidNoticeScheduled（含定时被拦原因）：公告闸仍不翻、面板有状态可亮', async () => {
    const { service, prisma } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ projectCode: 'SWHI-TP-2026120201' });
    prisma.bidProject.findMany.mockResolvedValue([
      { id: 'bp-1', round: 1, projectCode: 'BID-1', name: 'A', stage: 'SUBMIT', procurementMethod: '询比采购', evaluationMethod: 'COMPREHENSIVE', openTime: null, deadline: null, createdAt: new Date('2026-11-01') },
    ]);
    prisma.announcement.findMany.mockImplementation((args?: { where?: { status?: { in?: string[] } | string } }) => {
      // 已发布闸查询（status.in）与待发草稿查询（status='DRAFT'）分别供数
      if (args?.where?.status && typeof args.where.status === 'string') {
        return Promise.resolve([
          {
            id: 'ann-draft', title: '流标公告 — A', relatedProjectCode: 'BID-1', createdAt: new Date('2026-12-01'),
            status: 'DRAFT', metadata: { scheduledPublishDate: '2026-12-03T09:00+08:00', scheduledPublishError: { message: '同项目同类型共有 2 条定时待发公告，已暂停定时发布', code: 'SCHEDULED_DUPLICATE_PENDING' } },
          },
        ]);
      }
      return Promise.resolve([]);
    });

    const refs = await service.listBidProjectRefs('pm-1');

    const ref = refs[0] as any;
    expect(ref.failedBidNoticePublished).toBe(false); // 定时未到点：不算已发布
    expect(ref.failedBidNoticeScheduled).toMatchObject({
      id: 'ann-draft',
      title: '流标公告 — A',
      errorMessage: '同项目同类型共有 2 条定时待发公告，已暂停定时发布',
    });
    expect(ref.failedBidNoticeScheduled.publishAt).toBe(new Date('2026-12-03T09:00+08:00').toISOString());
  });

  it('早于该轮创建 / 无定时信息的草稿不算待发（普通存稿不打扰）', async () => {
    const { service, prisma } = makeService();
    prisma.projectManagementItem.findUnique.mockResolvedValue({ projectCode: 'SWHI-TP-2026120201' });
    prisma.bidProject.findMany.mockResolvedValue([
      { id: 'bp-1', round: 2, projectCode: 'BID-2', name: 'A', stage: 'SUBMIT', procurementMethod: '询比采购', evaluationMethod: 'COMPREHENSIVE', openTime: null, deadline: null, createdAt: new Date('2026-12-01') },
    ]);
    prisma.announcement.findMany.mockImplementation((args?: { where?: { status?: { in?: string[] } | string } }) => {
      if (args?.where?.status && typeof args.where.status === 'string') {
        return Promise.resolve([
          // 该轮创建之前落下的旧定时草稿（属上一轮）＋ 无定时信息的普通存稿
          { id: 'ann-old', title: '旧轮流标公告', relatedProjectCode: 'BID-2', createdAt: new Date('2026-11-01'), status: 'DRAFT', metadata: { scheduledPublishDate: '2026-12-03T09:00+08:00' } },
          { id: 'ann-plain', title: '普通存稿', relatedProjectCode: 'BID-2', createdAt: new Date('2026-12-02'), status: 'DRAFT', metadata: {} },
        ]);
      }
      return Promise.resolve([]);
    });

    const refs = await service.listBidProjectRefs('pm-1');

    expect((refs[0] as any).failedBidNoticeScheduled).toBeNull();
  });
});

  describe('list mine=true 补遗选择器过滤（2026-11-06 用户裁定：开标确认后的项目不可补遗）', () => {
    it('当前轮已 OPENING → 剔除；SUBMIT / 未建 BidProject → 保留', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementItem.findMany.mockResolvedValue([
        { id: 'pm-open', currentRound: 1, budgetAmount: null, createdBy: null, terminatedBy: null },
        { id: 'pm-submit', currentRound: 1, budgetAmount: null, createdBy: null, terminatedBy: null },
        { id: 'pm-nobp', currentRound: 1, budgetAmount: null, createdBy: null, terminatedBy: null },
      ]);
      prisma.bidProject.findMany.mockResolvedValue([
        { projectManagementItemId: 'pm-open', round: 1, stage: 'OPENING' },
        { projectManagementItemId: 'pm-submit', round: 1, stage: 'SUBMIT' },
      ]);
      const res = await service.list({ mine: 'true' } as never, { sub: 'staff-1', username: 's', role: 'staff' });
      expect(res.map((r: any) => r.id)).toEqual(['pm-submit', 'pm-nobp']);
      expect(prisma.projectManagementItem.findMany.mock.calls[0][0].where.createdById).toBe('staff-1');
    });

    it('旧轮 OPENING 但当前轮 SUBMIT（流标后再采购）→ 按当前轮判定保留', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementItem.findMany.mockResolvedValue([
        { id: 'pm-reproc', currentRound: 2, budgetAmount: null, createdBy: null, terminatedBy: null },
      ]);
      prisma.bidProject.findMany.mockResolvedValue([
        { projectManagementItemId: 'pm-reproc', round: 1, stage: 'OPENING' },
        { projectManagementItemId: 'pm-reproc', round: 2, stage: 'SUBMIT' },
      ]);
      const res = await service.list({ mine: 'true' } as never, { sub: 'staff-1', username: 's', role: 'staff' });
      expect(res.map((r: any) => r.id)).toEqual(['pm-reproc']);
    });

    it('mine 未传 → 不剔除（数据库/台账等既有口径不变，不触发 BP 查询）', async () => {
      const { service, prisma } = makeService();
      prisma.projectManagementItem.findMany.mockResolvedValue([
        { id: 'pm-open', currentRound: 1, budgetAmount: null, createdBy: null, terminatedBy: null },
      ]);
      const res = await service.list({} as never, { sub: 'leader-1', username: 'l', role: 'leader' });
      expect(res).toHaveLength(1);
      expect(prisma.bidProject.findMany).not.toHaveBeenCalled();
    });
  });

  describe('getArchiveDetail 评分段 buildArchiveScoreDetail（#121②：归档详情补评分明细）', () => {
    const mkModels = (over: Record<string, any> = {}) => ({
      bidProject: { findFirst: jest.fn().mockResolvedValue(over.bp ?? null) },
      bidScoreItem: { findMany: jest.fn().mockResolvedValue(over.items ?? []) },
      bidScoreRecord: { findMany: jest.fn().mockResolvedValue(over.records ?? []) },
      bidEvaluationResult: { findMany: jest.fn().mockResolvedValue(over.results ?? []) },
    });

    it('关联 BP 有结果 → 下发 评分项(category/得分点透传)+记录(passed 透传)+名次结果', async () => {
      const { service, prisma } = makeService();
      Object.assign(prisma, mkModels({
        bp: { id: 'bp1', projectCode: 'BID-1', name: '项目', stage: 'ARCHIVED', procurementMethod: '公开招标' },
        items: [
          { id: 'si1', name: '资格性审查', category: 'QUALIFICATION', maxScore: 0, points: [{ id: 'p1', name: '执照' }] },
          { id: 'si2', name: '商务评分', category: 'BUSINESS', maxScore: 20, points: [] },
        ],
        records: [
          { expertId: 'e1', supplierId: 's1', scoreItemId: 'si1', score: 0, passed: true },
          { expertId: 'e1', supplierId: 's1', scoreItemId: 'si2', score: 15, passed: null },
        ],
        results: [{ supplierId: 's1', supplierName: '甲', totalScore: 15, averageScore: 15, rank: 1, recommended: true, disqualified: false, bidPrice: 100 }],
      }));

      const detail = await (service as any).buildArchiveScoreDetail('pmi-1');

      expect(prisma.bidProject.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ projectManagementItemId: 'pmi-1', evaluationResults: { some: {} } }),
      }));
      expect(detail).toMatchObject({
        bidProject: { id: 'bp1', projectCode: 'BID-1' },
        items: [
          // category 透传——前端 ScoreSnapshotSection 通过性分支（通过 n/N 表决口径）依赖
          { id: 'si1', category: 'QUALIFICATION', points: [{ id: 'p1', name: '执照' }] },
          { id: 'si2', maxScore: 20 },
        ],
        records: [
          { scoreItemId: 'si1', passed: true },
          { scoreItemId: 'si2', score: 15 },
        ],
        results: [{ supplierName: '甲', rank: 1, recommended: true, disqualified: false, bidPrice: 100 }],
      });
    });

    it('无关联 BP / BP 无评标结果 → null（前端不渲染评分明细卡）', async () => {
      const { service, prisma } = makeService();
      Object.assign(prisma, mkModels({ bp: null }));
      await expect((service as any).buildArchiveScoreDetail('pmi-1')).resolves.toBeNull();

      Object.assign(prisma, mkModels({ bp: { id: 'bp1' }, results: [] }));
      await expect((service as any).buildArchiveScoreDetail('pmi-1')).resolves.toBeNull();
    });
  });


  describe('项目终止·关联公告回收站联动（2026-11-16 用户裁定：终止→公告移入回收站）', () => {
    it('P2-5：联动流标条件写——并发已终局（updateMany count=0）不覆盖 ARCHIVED、不写重复监督日志', async () => {
      const { service, prisma } = makeService();
      Object.assign(prisma, {
        project: { ...prisma.project, upsert: jest.fn().mockResolvedValue({ id: 'proj-1' }) },
        announcement: { ...prisma.announcement, update: jest.fn().mockResolvedValue({}), updateMany: jest.fn() },
        announcementHistory: { create: jest.fn().mockResolvedValue({}) },
        workArrangement: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
        // P2-5 核心：条件写命中 0 行（stage in 活动态 不满足——并发 archiveAll 已终局）
        bidProject: { ...prisma.bidProject, updateMany: jest.fn().mockResolvedValue({ count: 0 }), update: jest.fn() },
        procurementRound: { ...prisma.procurementRound, findFirst: jest.fn().mockResolvedValue(null) },
      });
      prisma.projectManagementItem.findUnique.mockResolvedValue({
        id: 'pm-01', title: '并发终止测试', projectCode: 'TEST-01',
        procurementMethod: '竞价采购', procurementCategory: '货物', projectReason: '测试',
        budgetAmount: 100, requesterDepartment: '采购中心', companyId: 'co-1', companyName: '测试公司',
        currentStage: 'BID_EVALUATION', status: 'ACTIVE', createdById: 'u-1',
      });
      prisma.projectManagementStage.findMany.mockResolvedValue([]);
      prisma.bidProject.findMany.mockResolvedValue([
        { id: 'bp-01', name: '已归档项目', stage: 'EVALUATING', projectCode: 'SWHI-X', procurementMethod: '竞价采购', assignedHostUserId: null },
      ]);
      prisma.department.findFirst.mockResolvedValue({ id: 'dept-1' });
      prisma.procurementRound.create.mockResolvedValue({ id: 'round-1' });
      prisma.projectManagementItem.update.mockResolvedValue({ id: 'pm-01', status: 'TERMINATED' });
      prisma.user.findUnique.mockResolvedValue({ displayName: 'op', username: 'op' });
      prisma.announcement.findMany.mockResolvedValue([]);

      await service.terminateProject('pm-01', { reason: '并发测试' }, 'u-1');

      // 条件写形状：where 含活动态白名单（防退化为无条件覆盖）
      expect(prisma.bidProject.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'bp-01', stage: { in: ['DOWNLOAD', 'SUBMIT', 'OPENING', 'EVALUATING'] } }),
          data: expect.objectContaining({ stage: 'ABORTED' }),
        }),
      );
      expect(prisma.bidProject.update).not.toHaveBeenCalled(); // 不得回退无条件 update
      // count=0 → 无流标监督日志（该家已被并发处置）
      const abortLogs = prisma.bidSupervisionLog.create.mock.calls
        .map((c: any[]) => c[0].data)
        .filter((d: any) => d.action === '流标');
      expect(abortLogs).toHaveLength(0);
    });

    it('P2-5：completeProject 事务内复查 BID_IN_PROGRESS——并发使活动项目复活 → 409', async () => {
      const { service, prisma } = makeService();
      // 事务前闸通过（无活动项目）、事务内复查发现活动项目（并发窗口）
      prisma.bidProject.findMany.mockResolvedValue([]);
      prisma.bidProject.count.mockResolvedValue(1); // 事务内复查命中
      prisma.projectManagementItem.findUnique.mockResolvedValue({
        id: 'pm-02', title: '归档测试', projectCode: 'TEST-02',
        procurementMethod: '竞价采购', procurementCategory: '货物', projectReason: '测试',
        budgetAmount: 100, requesterDepartment: '采购中心', companyId: 'co-1', companyName: '测试公司',
        currentStage: 'CONTRACT', status: 'ACTIVE', createdById: 'u-1',
      });
      prisma.projectManagementStage.findMany.mockResolvedValue([
        { stageName: '合同', stageOrder: 9, status: 'COMPLETED' },
      ]);
      prisma.procurementDateOf?.mockResolvedValue?.(null);

      await expect(service.completeProject('pm-02', { confirmedCompleted: true } as any, 'u-1'))
        .rejects.toMatchObject({ response: { code: 'BID_IN_PROGRESS' } });
    });


    it('终止时关联已发布公告移入回收站：HIDDEN + metadata.recycle 快照 + 历史 HIDE（按操作人姓名）', async () => {
      const { service, prisma } = makeService();
      // 终止链路独有模型 mock（harness 默认未挂）：Object.assign 本地补齐
      Object.assign(prisma, {
        project: { ...prisma.project, upsert: jest.fn().mockResolvedValue({ id: 'proj-1' }) },
        announcement: { ...prisma.announcement, update: jest.fn().mockResolvedValue({}), updateMany: jest.fn() },
        announcementHistory: { create: jest.fn().mockResolvedValue({}) },
        workArrangement: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
        bidProject: { ...prisma.bidProject, update: jest.fn().mockResolvedValue({}) },
        procurementRound: { ...prisma.procurementRound, findFirst: jest.fn().mockResolvedValue(null) },
      });
      prisma.projectManagementItem.findUnique.mockResolvedValue({
        id: 'pm-01', title: '竞价采购测试', projectCode: 'JJ-TEST-01',
        procurementMethod: '竞价采购', procurementCategory: '货物', projectReason: '测试',
        budgetAmount: 100, requesterDepartment: '采购中心', companyId: 'co-1', companyName: '测试公司',
        currentStage: 'BID_EVALUATION', status: 'ACTIVE', createdById: 'u-1',
      });
      prisma.projectManagementStage.findMany.mockResolvedValue([]);
      prisma.bidProject.findMany.mockResolvedValue([
        { id: 'bp-01', name: '竞价项目', stage: 'SUBMIT', projectCode: 'SWHI-JJ-X', procurementMethod: '竞价采购', assignedHostUserId: null },
      ]);
      prisma.department.findFirst.mockResolvedValue({ id: 'dept-1' });
      prisma.procurementRound.create.mockResolvedValue({ id: 'round-1' });
      prisma.projectManagementItem.update.mockResolvedValue({ id: 'pm-01', status: 'TERMINATED' });
      prisma.user.findUnique.mockResolvedValue({ displayName: '采购中心领导 02', username: 'Swhi-CGZX-02' });
      // 关联公告三态：PUBLISHED 收、DRAFT（发布中竞态）收、已在回收站的跳过。
      // findMany 按 where.status.in + 已收集合模拟 DB 状态（in-tx 收走后事务后补扫应空转）
      const ANN_FIXTURES = [
        { id: 'ann-1', status: 'PUBLISHED', title: '竞价采购公告 X', type: 'BID_NOTICE', metadata: { foo: 1 } },
        { id: 'ann-2', status: 'DRAFT', title: '发布中草稿', type: 'BID_NOTICE', metadata: null },
        { id: 'ann-3', status: 'HIDDEN', title: '已在回收站', type: 'BID_NOTICE', metadata: {} },
      ];
      const hiddenIds = new Set<string>();
      prisma.announcement.update.mockImplementation(async (args: any) => { hiddenIds.add(args.where.id); return {}; });
      prisma.announcement.findMany.mockImplementation(async (args: any) =>
        ANN_FIXTURES.filter(a => (args?.where?.status?.in ?? []).includes(a.status) && !hiddenIds.has(a.id)));

      const res = await service.terminateProject('pm-01', { reason: '需求取消' }, 'u-1', { sub: 'u-1', id: 'u-1', role: 'staff' } as any);

      expect(res.status).toBe('TERMINATED');
      // 收进回收站的 id 集合 = ann-1(PUBLISHED) + ann-2(DRAFT)；ann-3 已在回收站（HIDDEN）不再收；
      // 事务后补扫对已收件空转（总调用恰 2 次而非重复收）
      expect(new Set(hiddenIds)).toEqual(new Set(['ann-1', 'ann-2']));
      expect(prisma.announcement.update).toHaveBeenCalledTimes(2);
      const first = prisma.announcement.update.mock.calls.find((c: any[]) => c[0].where.id === 'ann-1')![0];
      expect(first.data.status).toBe('HIDDEN');
      expect(first.data.metadata.recycle).toMatchObject({ from: 'PUBLISHED', action: 'HIDDEN', by: '采购中心领导 02' });
      expect(first.data.metadata.foo).toBe(1); // 其余 metadata 键保留
      expect(prisma.announcementHistory.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          announcementId: 'ann-1', action: 'HIDE', status: 'HIDDEN', changedFields: ['status'],
          operatorId: 'u-1', operatorName: '采购中心领导 02',
        }),
      });
    });
  });

  describe('persistUploadedFile MinIO 副本双写', () => {
    const writeCopyMock = writeAttachmentCopy as unknown as jest.Mock;
    const file = {
      originalname: '测试.pdf',
      buffer: Buffer.from('dual-track'),
      mimetype: 'application/pdf',
      size: 10,
    } as Express.Multer.File;

    beforeEach(() => {
      writeCopyMock.mockReset();
    });

    it('本地写成功后以 (objectKey, buffer, mimetype) 落 MinIO 副本恰一次', async () => {
      writeCopyMock.mockResolvedValue(true);
      const { service } = makeService();

      const result = await (service as unknown as {
        persistUploadedFile: (f: Express.Multer.File, p: string, u?: string) => Promise<{ absolutePath: string; attachment: { objectKey: string } }>;
      }).persistUploadedFile(file, 'tender_document', 'u-1');

      expect(result.attachment.objectKey).toMatch(/^project-management\/\d+-tender_document-/);
      expect(writeCopyMock).toHaveBeenCalledTimes(1);
      expect(writeCopyMock).toHaveBeenCalledWith(result.attachment.objectKey, file.buffer, file.mimetype);
    });

    it('副本失败（false）不阻断——persistUploadedFile 照常返回', async () => {
      writeCopyMock.mockResolvedValue(false);
      const { service } = makeService();

      const result = await (service as unknown as {
        persistUploadedFile: (f: Express.Multer.File, p: string, u?: string) => Promise<{ absolutePath: string; attachment: { objectKey: string } }>;
      }).persistUploadedFile(file, 'tender_document', 'u-1');

      expect(result.attachment.objectKey).toMatch(/^project-management\//);
      expect(result.absolutePath).toContain('uploads');
    });
  });

  describe('附件读取本地→MinIO 回退', () => {
    const readBufferMock = readAttachmentBuffer as unknown as jest.Mock;
    const statMock = stat as unknown as jest.Mock;
    const ATT_ROW = {
      id: 'att-1',
      fileName: '谈判文件.pdf',
      objectKey: 'project-management/100-x-谈判文件.pdf',
      mimeType: 'application/pdf',
    };

    beforeEach(() => {
      readBufferMock.mockReset();
      statMock.mockReset();
      statMock.mockResolvedValue(null); // 默认本地 miss → 走 MinIO 回退
    });

    it('getAttachmentFile 双轨皆失 → 404 带 ATTACHMENT_FILE_MISSING', async () => {
      readBufferMock.mockResolvedValue(null);
      const { service, prisma } = makeService();
      prisma.attachment.findUnique.mockResolvedValue(ATT_ROW);

      await expect(
        (service as unknown as { getAttachmentFile: (id: string) => Promise<unknown> }).getAttachmentFile('att-1'),
      ).rejects.toMatchObject({
        response: { code: 'ATTACHMENT_FILE_MISSING', error: expect.stringContaining('附件文件缺失') },
      });
    });

    it('getAttachmentFile 本地 miss + MinIO 命中 → 物化后返回 buffer', async () => {
      readBufferMock.mockResolvedValue(Buffer.from('from-minio'));
      const { service, prisma, writeFileMock, readFileMock, mkdirMock } = makeService();
      prisma.attachment.findUnique.mockResolvedValue(ATT_ROW);
      readFileMock.mockResolvedValue(Buffer.from('from-minio'));

      const result = await (service as unknown as {
        getAttachmentFile: (id: string) => Promise<{ buffer: Buffer; mimeType: string; fileName: string }>;
      }).getAttachmentFile('att-1');

      expect(result.buffer.toString()).toBe('from-minio');
      // 类型改按内容识别（审计第 2 处 N9-1）：这段样本不是 PDF，不再回库里声明的类型
      expect(result.mimeType).toBe('application/octet-stream');
      expect(result.fileName).toBe('谈判文件.pdf');
      expect(writeFileMock).toHaveBeenCalledWith(
        expect.stringContaining(ATT_ROW.objectKey),
        Buffer.from('from-minio'),
      );
      expect(mkdirMock).toHaveBeenCalled();
    });

    it('ensureAttachmentLocal：本地命中 → 直返路径且不触 MinIO；双失 → null 且不写盘', async () => {
      const { service, writeFileMock } = makeService();

      // 本地命中快路径
      statMock.mockResolvedValue({ isFile: () => true });
      const hit = await (service as unknown as { ensureAttachmentLocal: (k: string) => Promise<string | null> }).ensureAttachmentLocal(ATT_ROW.objectKey);
      expect(hit).toContain(ATT_ROW.objectKey);
      expect(readBufferMock).not.toHaveBeenCalled();
      expect(writeFileMock).not.toHaveBeenCalled();

      // 双失
      statMock.mockResolvedValue(null);
      readBufferMock.mockResolvedValue(null);
      const miss = await (service as unknown as { ensureAttachmentLocal: (k: string) => Promise<string | null> }).ensureAttachmentLocal(ATT_ROW.objectKey);
      expect(miss).toBeNull();
      expect(writeFileMock).not.toHaveBeenCalled();
    });
  });

  describe('分析/派生读端 MinIO 回退', () => {
    const readBufferMock = readAttachmentBuffer as unknown as jest.Mock;
    const statMock = stat as unknown as jest.Mock;
    const ATT_ROW = {
      id: 'att-4',
      fileName: '直谈报告.pdf',
      objectKey: 'project-management/200-x-直谈报告.pdf',
      mimeType: 'application/pdf',
    };

    beforeEach(() => {
      readBufferMock.mockReset();
      statMock.mockReset();
      statMock.mockResolvedValue(null);
    });

    it('extractFileTextWithOcr 收 Buffer → parseWithOcr 文本（截 8000）', async () => {
      const { service, documentParser } = makeService();
      const ocrMock = (documentParser as unknown as { parseWithOcr: jest.Mock }).parseWithOcr;
      ocrMock.mockResolvedValue('x'.repeat(9000));

      const input = Buffer.from('pdf');
      const out = await (service as unknown as {
        extractFileTextWithOcr: (b: Buffer, m: string, f: string) => Promise<string>;
      }).extractFileTextWithOcr(input, 'application/pdf', 'a.pdf');

      expect(out.length).toBe(8000);
      expect(ocrMock).toHaveBeenCalledWith(input, 'application/pdf', 'a.pdf', undefined, { source: '项目附件解析' });
    });

    it('attachmentExtractedText：双失 → 空串不抛；MinIO 命中 → 提取文本', async () => {
      const { service, documentParser } = makeService();

      readBufferMock.mockResolvedValue(null);
      const empty = await (service as unknown as {
        attachmentExtractedText: (a: { objectKey: string; mimeType: string | null; fileName: string }) => Promise<string>;
      }).attachmentExtractedText(ATT_ROW);
      expect(empty).toBe('');

      readBufferMock.mockResolvedValue(Buffer.from('pdf'));
      (documentParser as unknown as { parseWithOcr: jest.Mock }).parseWithOcr.mockResolvedValue('提取文本');
      const text = await (service as unknown as {
        attachmentExtractedText: (a: { objectKey: string; mimeType: string | null; fileName: string }) => Promise<string>;
      }).attachmentExtractedText(ATT_ROW);
      expect(text).toBe('提取文本');
    });

    it('getAttachmentParagraphs 双失 → 404 ATTACHMENT_FILE_MISSING', async () => {
      readBufferMock.mockResolvedValue(null);
      const { service, prisma } = makeService();
      prisma.attachment.findUnique.mockResolvedValue(ATT_ROW);

      await expect(
        (service as unknown as { getAttachmentParagraphs: (id: string) => Promise<unknown> }).getAttachmentParagraphs('att-4'),
      ).rejects.toMatchObject({
        response: { code: 'ATTACHMENT_FILE_MISSING' },
      });
    });
  });

  describe('附件删除 MinIO 副本双清', () => {
    const removeCopyMock = removeAttachmentCopy as unknown as jest.Mock;

    it('deleteAttachment → 两轨文件交 removeAttachmentFiles 以 objectKey 处理一次', async () => {
      removeCopyMock.mockReset();
      const removeFilesMock = removeAttachmentFiles as unknown as jest.Mock;
      removeFilesMock.mockReset();
      removeFilesMock.mockResolvedValue(undefined);
      const { service, prisma } = makeService();
      // stageId=null：三闸走早退（MUT 属主对齐 / FROZEN 直接返回），且跳过缓存重建分支
      prisma.attachment.findUnique.mockResolvedValue({
        id: 'att-5',
        fileName: 'x.pdf',
        objectKey: 'project-management/300-x.pdf',
        projectManagementItemId: 'pm-1',
        projectManagementStageId: null,
      });
      prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ACTIVE' });

      await (service as unknown as { deleteAttachment: (p: string, a: string) => Promise<void> }).deleteAttachment('pm-1', 'att-5');

      expect(removeFilesMock).toHaveBeenCalledTimes(1);
      expect(removeFilesMock).toHaveBeenCalledWith('project-management/300-x.pdf');
    });
  });

  describe('终审修复轮（2026-11-20 review）', () => {
    const readBufferMock = readAttachmentBuffer as unknown as jest.Mock;
    const statMock = stat as unknown as jest.Mock;
    const removeCopyMock = removeAttachmentCopy as unknown as jest.Mock;

    beforeEach(() => {
      readBufferMock.mockReset();
      statMock.mockReset();
      statMock.mockResolvedValue(null);
      removeCopyMock.mockReset();
    });

    it('I1: saveAttachmentParagraphs 替换旧件 → 旧 objectKey 的 MinIO 副本同删（第五删除点）', async () => {
      const JSZipMod = require('jszip');
      const zip = new JSZipMod();
      zip.file('word/document.xml', '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>旧段落</w:t></w:r></w:p></w:body></w:document>');
      const docx = await zip.generateAsync({ type: 'nodebuffer' });

      const { service, prisma, readFileMock } = makeService();
      prisma.attachment.findUnique.mockResolvedValue({
        id: 'att-old',
        fileName: '采购文件.docx',
        objectKey: 'project-management/800-old.docx',
        projectManagementItemId: 'pm-1',
        projectManagementStageId: null,
      });
      prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ACTIVE' });
      (prisma.attachment as unknown as { create: jest.Mock }).create = jest.fn().mockResolvedValue({ id: 'att-new' });
      (prisma.attachment as unknown as { delete: jest.Mock }).delete = jest.fn().mockResolvedValue({ id: 'att-old' });
      readBufferMock.mockResolvedValue(docx);
      readFileMock.mockResolvedValue(docx);
      jest.spyOn(service as never as { persistUploadedFile: () => Promise<unknown> }, 'persistUploadedFile')
        .mockResolvedValue({ absolutePath: '/tmp/new.docx', attachment: { fileName: '采购文件.docx', objectKey: 'project-management/900-new.docx', mimeType: 'a', fileSize: 1, uploadedById: 'u-1' } });

      await (service as unknown as {
        saveAttachmentParagraphs: (p: string, d: { attachmentId: string; paragraphs: Array<{ index: number; text: string }> }, u?: string) => Promise<unknown>;
      }).saveAttachmentParagraphs('pm-1', { attachmentId: 'att-old', paragraphs: [] }, 'u-1');

      expect(removeCopyMock).toHaveBeenCalledWith('project-management/800-old.docx');
    });

    it('I2: parseAnnouncementFields 本地 miss + MinIO 副本命中 → 公告字段预填复活（不再静默 null）', async () => {
      const { service, prisma, aiService, readFileMock } = makeService();
      (prisma.projectManagementStage as unknown as { findFirst: jest.Mock }).findFirst = jest.fn().mockResolvedValue({
        id: 'st-1',
        attachments: [{ fileName: '采购文件.docx', objectKey: 'project-management/700-x.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }],
      });
      readFileMock.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })); // 旧代码的本地读取确实失败
      readBufferMock.mockResolvedValue(Buffer.from('docx-copy'));
      (aiService as unknown as { chatJson: jest.Mock }).chatJson = jest.fn().mockResolvedValue({ projectName: '测试项目' });

      const out = await (service as unknown as { parseAnnouncementFields: (p: string) => Promise<{ extractedText: string } | null> }).parseAnnouncementFields('pm-1');

      expect(out).not.toBeNull();
      expect(out!.extractedText).toBe('公告提取文本');
    });
  });

  describe('终审 Minor 修复（2026-11-20 review）', () => {
    const readBufferMock = readAttachmentBuffer as unknown as jest.Mock;
    const statMock = stat as unknown as jest.Mock;
    const renameMock = rename as unknown as jest.Mock;

    beforeEach(() => {
      readBufferMock.mockReset();
      statMock.mockReset();
      renameMock.mockReset();
    });

    it('M1: 物化走临时文件+rename 原子落位——writeFile 不直接写终路径（并发防半文件）', async () => {
      const { service, writeFileMock, mkdirMock } = makeService();
      statMock.mockResolvedValue(null);
      readBufferMock.mockResolvedValue(Buffer.from('m1-bytes'));

      const out = await (service as unknown as { ensureAttachmentLocal: (k: string) => Promise<string | null> }).ensureAttachmentLocal('project-management/m1.pdf');

      expect(out).toContain('project-management/m1.pdf');
      expect(writeFileMock).toHaveBeenCalledWith(expect.stringMatching(/m1\.pdf\.tmp-/), Buffer.from('m1-bytes'));
      expect(writeFileMock).not.toHaveBeenCalledWith(expect.stringMatching(/^.*m1\.pdf$/), expect.any(Buffer));
      expect(renameMock).toHaveBeenCalledWith(
        expect.stringMatching(/m1\.pdf\.tmp-/),
        expect.stringContaining('project-management/m1.pdf'),
      );
      expect(mkdirMock).toHaveBeenCalled();
    });

    it('M5: stat 未显式配置（工厂默认）→ ensureAttachmentLocal 干净返 null 不崩', async () => {
      const { service } = makeService();
      readBufferMock.mockResolvedValue(null);
      // 故意不设 statMock——工厂默认须安全（此前 undefined.catch 会 TypeError）

      const out = await (service as unknown as { ensureAttachmentLocal: (k: string) => Promise<string | null> }).ensureAttachmentLocal('project-management/m5.pdf');

      expect(out).toBeNull();
    });
  });

  describe('落盘路径单一解析（审计第 2 处：封 N3-1、N3-2）', () => {
    const real = jest.requireActual('node:fs/promises') as typeof import('node:fs/promises');
    const removeFiles = removeAttachmentFiles as jest.Mock;
    let home: string;
    let tmp: string;
    let probe: string;

    /** 这几条用例要真读文件：把工厂桩指回真实实现。makeService 会把它们重置成空桩，所以必须放在它之后 */
    const useRealFs = () => {
      (stat as jest.Mock).mockImplementation(real.stat);
      (readFile as jest.Mock).mockImplementation(real.readFile);
    };

    beforeEach(async () => {
      home = process.cwd();
      tmp = await real.mkdtemp(join(tmpdir(), 'pmi-resolve-'));
      process.chdir(tmp);
      await real.mkdir(resolve(tmp, 'uploads/project-management'), { recursive: true });
      // 探针放在 uploads/ 的上一层：库里把键写成 ../probe.txt，修复前它就指向这个文件
      probe = resolve(tmp, 'probe.txt');
      await real.writeFile(probe, 'PROBE');
      removeFiles.mockReset();
    });
    afterEach(async () => {
      process.chdir(home);
      await real.rm(tmp, { recursive: true, force: true });
    });

    it('键越界的存量行（../probe.txt）：读附件 400 INVALID_OBJECT_KEY，探针读不出来', async () => {
      const ctx = makeService();
      useRealFs();
      ctx.prisma.attachment.findUnique.mockResolvedValue({ id: 'att-x', fileName: 'probe.txt', objectKey: '../probe.txt', mimeType: 'text/plain' });

      await expect(ctx.service.getAttachmentFile('att-x')).rejects.toMatchObject({ response: { code: 'INVALID_OBJECT_KEY' } });
      expect(await real.readFile(probe, 'utf8')).toBe('PROBE');
    });

    it('键不在白名单前缀的存量行（knowledge/x）：同样 400，不去对象存储按原始全键取', async () => {
      const ctx = makeService();
      useRealFs();
      ctx.prisma.attachment.findUnique.mockResolvedValue({ id: 'att-x', fileName: 'x', objectKey: 'knowledge/x', mimeType: 'text/plain' });
      (readAttachmentBuffer as jest.Mock).mockClear();

      await expect(ctx.service.getAttachmentFile('att-x')).rejects.toMatchObject({ response: { code: 'INVALID_OBJECT_KEY' } });
      expect(readAttachmentBuffer).not.toHaveBeenCalled();
    });

    it('键越界的存量行：删附件照常删行，文件交 removeAttachmentFiles（它对白名单外的键不碰文件）', async () => {
      const ctx = makeService();
      ctx.prisma.attachment.findUnique.mockResolvedValue({ id: 'att-x', fileName: 'probe.txt', objectKey: '../probe.txt', projectManagementItemId: 'pm-1', projectManagementStageId: null });
      ctx.prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ACTIVE' });

      await (ctx.service as unknown as { deleteAttachment: (p: string, a: string) => Promise<void> }).deleteAttachment('pm-1', 'att-x');

      expect(ctx.prisma.attachment.delete).toHaveBeenCalledWith({ where: { id: 'att-x' } });
      expect(removeFiles).toHaveBeenCalledTimes(1);
      expect(removeFiles).toHaveBeenCalledWith('../probe.txt');
    });

    it('修订版本归档：源键越界 → 400，不读探针', async () => {
      const ctx = makeService();
      useRealFs();

      await expect((ctx.service as unknown as { archiveAttachmentVersion: (id: string, key: string, size: number, hash: string, uid?: string) => Promise<void> })
        .archiveAttachmentVersion('a1', '../probe.txt', 5, 'h')).rejects.toMatchObject({ response: { code: 'INVALID_OBJECT_KEY' } });
    });

    it('readAttachmentText：键不在白名单 → 抛出，不去对象存储按原始全键取（分析与归档的调用点都包着 try/catch，只跳过这一个文件）', async () => {
      const ctx = makeService();
      useRealFs();

      await expect((ctx.service as unknown as { readAttachmentText: (k: string, m?: string | null, f?: string) => Promise<string> })
        .readAttachmentText('knowledge/x', 'application/pdf', 'x.pdf')).rejects.toBeTruthy();
      expect(ctx.storage.download).not.toHaveBeenCalled();
    });

    it('replaceAttachmentWithText：旧附件的两轨文件交 removeAttachmentFiles', async () => {
      const { service, prisma } = makeService();
      (writeAttachmentCopy as jest.Mock).mockResolvedValue(true);
      prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ACTIVE' });
      prisma.attachment.findUnique.mockResolvedValue({ id: 'old-1', fileName: '旧.docx', objectKey: 'project-management/1-old.docx', projectManagementItemId: 'pm-1', projectManagementStageId: null });
      // 本条只看「旧附件的两轨文件交给谁」。落盘那一步另有存量缺陷（文件名以 Buffer 传入、一进来就抛错，
      // 且不建新附件记录），另票处理——这里把它换掉，免得用例还没走到删除那一行就断在别处
      jest.spyOn(service as unknown as { persistUploadedFile: (...args: unknown[]) => Promise<unknown> }, 'persistUploadedFile')
        .mockResolvedValue({ absolutePath: '/not-used', attachment: { objectKey: 'project-management/1-new.docx' } });

      await service.replaceAttachmentWithText('pm-1', 'old-1', '新文本', '新.docx', 'u-1');

      expect(removeFiles).toHaveBeenCalledTimes(1);
      expect(removeFiles).toHaveBeenCalledWith('project-management/1-old.docx');
    });

    it('服务里不再有绕过解析函数、直接拿键拼 uploads 路径的写法（读源码守接线）', () => {
      const source = stripComments(readFileSync(resolve(__dirname, 'project-management.service.ts'), 'utf8'));
      // 排除的只是归档根目录那两处（第三个参数就是 'archive' 本身）；'archive' 后面还接着别的参数的照样要抓
      const bare = source.match(/resolve\(process\.cwd\(\), 'uploads', (?!'archive'\))[^)]*\)/g) ?? [];
      expect(bare).toEqual([]);
      expect(source).not.toMatch(/this\.storage\.download\(/);
    });

  });

  describe('上传即登记、建项目只认 id（审计第 2 处：封 N3-1 的写入半边、N3-4）', () => {
    const FILE = (buf: Buffer, mimetype = 'text/plain', declaredSize = buf.length) =>
      ({ originalname: '立项表.txt', buffer: buf, mimetype, size: declaredSize, fieldname: 'file', encoding: '7bit', stream: null, destination: '', filename: '', path: '' }) as unknown as Express.Multer.File;
    const BASE = { requesterName: '张三', requesterDepartment: '采购中心', procurementMethod: '询比采购', procurementCategory: '货物', procurementOrganizationForm: '自行招标', budgetAmount: 10, isAnnualBudget: false, hasProcurementDemand: false, projectReason: '测试', supplierRequirements: '无' };
    const mockCreatePath = (prisma: any) => {
      prisma.department.upsert.mockResolvedValue({ id: 'dept-01', name: '采购中心' });
      prisma.projectManagementItem.create.mockResolvedValue({ id: 'pm-c', title: '认领', currentStage: 'INITIATION', status: 'ACTIVE' });
      prisma.projectManagementStage.createMany.mockResolvedValue({ count: 8 });
      prisma.projectManagementStage.findFirst.mockImplementation(({ where }: any) => Promise.resolve(where.stageKey ? { id: `st-${where.stageKey}`, stageKey: where.stageKey } : undefined));
      prisma.attachment.updateMany.mockResolvedValue({ count: 1 });
    };

    it('extractInitiationFromUploadedFile：落盘后先登记一条不挂项目、不挂阶段的暂存行；返回里没有存储键', async () => {
      const { service, prisma } = makeService();
      prisma.attachment.create.mockResolvedValue({ id: 'stg-1', fileName: '立项表.txt', mimeType: 'text/plain', fileSize: 5 });

      const result = await service.extractInitiationFromUploadedFile(FILE(Buffer.from('hello')), 'u-1');

      const [args] = prisma.attachment.create.mock.calls[0];
      expect(args.data).toMatchObject({
        attachmentType: 'SUPPORTING_MATERIAL', fileName: '立项表.txt',
        objectKey: expect.stringMatching(/^project-management\/\d+-initiation-/),
        mimeType: 'text/plain', fileSize: 5, uploadedById: 'u-1', sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(args.data).not.toHaveProperty('projectManagementItemId');
      expect(args.data).not.toHaveProperty('projectManagementStageId');
      expect(args.select).toEqual({ id: true, fileName: true, mimeType: true, fileSize: true });
      expect(result.attachment).toEqual({ id: 'stg-1', fileName: '立项表.txt', mimeType: 'text/plain', fileSize: 5 });
    });

    it('extractDemandFromUploadedFile：同样登记暂存行', async () => {
      const { service, prisma } = makeService();
      prisma.attachment.create.mockResolvedValue({ id: 'stg-2', fileName: '需求表.txt', mimeType: 'text/plain', fileSize: 5 });

      const result = await service.extractDemandFromUploadedFile(FILE(Buffer.from('hello')), 'u-1');

      expect(prisma.attachment.create.mock.calls[0][0].data).toMatchObject({ uploadedById: 'u-1', objectKey: expect.stringMatching(/^project-management\/\d+-demand-/) });
      expect(result.attachment.id).toBe('stg-2');
    });

    it('类型按内容识别、大小按实际字节数：内容是 PDF、声明成 octet-stream 且自报 1 字节 → application/pdf、真实长度；认不出取声明类型', async () => {
      const { service, prisma } = makeService();
      prisma.attachment.create.mockImplementation(async ({ data }: any) => ({ id: 'stg-3', fileName: data.fileName, mimeType: data.mimeType, fileSize: data.fileSize }));
      const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n');

      await service.extractInitiationFromUploadedFile(FILE(PDF, 'application/octet-stream', 1), 'u-1');
      expect(prisma.attachment.create.mock.calls[0][0].data).toMatchObject({ mimeType: 'application/pdf', fileSize: PDF.length });

      await service.extractInitiationFromUploadedFile(FILE(Buffer.from('plain'), 'text/html'), 'u-1');
      expect(prisma.attachment.create.mock.calls[1][0].data).toMatchObject({ mimeType: 'text/html' });
    });

    it('取文失败（识别服务也救不回来）：暂存行已经建好、照常返回——不留一个库里没账的文件', async () => {
      const { service, prisma, documentParser } = makeService();
      prisma.attachment.create.mockResolvedValue({ id: 'stg-4', fileName: '立项表.txt', mimeType: 'text/plain', fileSize: 5 });
      documentParser.parse.mockRejectedValue(new Error('parser down'));
      documentParser.parseWithOcr.mockRejectedValue(new Error('ocr down'));

      await expect(service.extractInitiationFromUploadedFile(FILE(Buffer.from('hello')), 'u-1')).resolves.toMatchObject({ attachment: { id: 'stg-4' }, extractedText: '' });
      expect(prisma.attachment.create).toHaveBeenCalledTimes(1);
    });

    it('认领不到（不是本人上传、已被别的项目用掉、或 id 不存在）→ 400 ATTACHMENT_NOT_CLAIMABLE', async () => {
      const { service, prisma } = makeService();
      mockCreatePath(prisma);
      prisma.attachment.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.createFromInitiation({ ...BASE, procurementTitle: '认领失败', initiationAttachments: [{ attachmentId: '别人的' }] } as never, {}, 'u-2'))
        .rejects.toMatchObject({ response: { code: 'ATTACHMENT_NOT_CLAIMABLE' } });
    });

    it('带附件却拿不到登录人 → 400 ATTACHMENT_NOT_CLAIMABLE（不能让「上传人为空」这个过滤条件被静默忽略）', async () => {
      const { service, prisma } = makeService();
      mockCreatePath(prisma);

      await expect(service.createFromInitiation({ ...BASE, procurementTitle: '无登录人', initiationAttachments: [{ attachmentId: 'stg-1' }] } as never, {}, undefined))
        .rejects.toMatchObject({ response: { code: 'ATTACHMENT_NOT_CLAIMABLE' } });
      expect(prisma.attachment.updateMany).not.toHaveBeenCalled();
    });

    it('同一个暂存 id 在一份请求里出现两次 → 只认领一次', async () => {
      const { service, prisma } = makeService();
      mockCreatePath(prisma);

      await service.createFromInitiation({ ...BASE, procurementTitle: '重复 id', initiationAttachments: [{ attachmentId: 'stg-1' }, { attachmentId: 'stg-1' }] } as never, {}, 'u-1');

      expect(prisma.attachment.updateMany).toHaveBeenCalledTimes(1);
    });

    it('项目创建人取第三个参数（登录人），不再读请求体', async () => {
      const { service, prisma } = makeService();
      mockCreatePath(prisma);

      // 请求体里即使带了创建人也无视（公司归属传空：带上公司会去查公司主数据，与本条无关）
      await service.createFromInitiation({ ...BASE, procurementTitle: '创建人', createdById: 'body-user' } as never, {}, 'u-1');

      expect(prisma.projectManagementItem.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ createdById: 'u-1' }) }));
    });

    it('空文件：大小按实际字节数落 0（旧校验要求不小于 1，那是信客户端的说法）', async () => {
      const { service, prisma } = makeService();
      prisma.attachment.create.mockResolvedValue({ id: 'stg-5', fileName: '立项表.txt', mimeType: 'text/plain', fileSize: 0 });

      const result = await service.extractInitiationFromUploadedFile(FILE(Buffer.alloc(0)), 'u-1');

      expect(prisma.attachment.create.mock.calls[0][0].data).toMatchObject({ fileSize: 0 });
      expect(result.attachment.fileSize).toBe(0);
    });

    it('登记暂存行失败：库里没有别的行用这个键时，刚落盘的文件删掉（不留一个没有行的文件），错误照常抛出', async () => {
      const { service, prisma } = makeService();
      const removeFiles = removeAttachmentFiles as jest.Mock;
      removeFiles.mockReset();
      removeFiles.mockResolvedValue(undefined);
      prisma.attachment.create.mockRejectedValue(new Error('db down'));

      await expect(service.extractInitiationFromUploadedFile(FILE(Buffer.from('hello')), 'u-1')).rejects.toThrow('db down');

      const key = prisma.attachment.create.mock.calls[0][0].data.objectKey as string;
      expect(key).toMatch(/^project-management\/\d+-initiation-/);
      expect(prisma.attachment.findFirst).toHaveBeenCalledWith({ where: { objectKey: key }, select: { id: true } });
      expect(removeFiles).toHaveBeenCalledTimes(1);
      expect(removeFiles).toHaveBeenCalledWith(key);
    });

    it('登记暂存行失败、但库里已有行用着同一个键（同毫秒同名撞键）：文件不动——它归先来的那一行', async () => {
      const { service, prisma } = makeService();
      const removeFiles = removeAttachmentFiles as jest.Mock;
      removeFiles.mockReset();
      removeFiles.mockResolvedValue(undefined);
      prisma.attachment.create.mockRejectedValue(new Error('unique violated'));
      prisma.attachment.findFirst.mockResolvedValue({ id: 'earlier' });

      await expect(service.extractInitiationFromUploadedFile(FILE(Buffer.from('hello')), 'u-1')).rejects.toThrow('unique violated');

      expect(removeFiles).not.toHaveBeenCalled();
    });

    it('清理没清成也不改写原来的错误：查库就失败时不删文件，抛的还是登记时的那个错', async () => {
      const { service, prisma } = makeService();
      const removeFiles = removeAttachmentFiles as jest.Mock;
      removeFiles.mockReset();
      removeFiles.mockResolvedValue(undefined);
      prisma.attachment.create.mockRejectedValue(new Error('db down'));
      prisma.attachment.findFirst.mockRejectedValue(new Error('also down'));

      await expect(service.extractInitiationFromUploadedFile(FILE(Buffer.from('hello')), 'u-1')).rejects.toThrow('db down');

      expect(removeFiles).not.toHaveBeenCalled();
    });
  });

  describe('立项提取走 AI（2026-12-29 AI 权威化 #1：创建向导的 extract-initiation）', () => {
    const FILE = (buf: Buffer) =>
      ({ originalname: '立项申请表.txt', buffer: buf, mimetype: 'text/plain', size: buf.length, fieldname: 'file', encoding: '7bit', stream: null, destination: '', filename: '', path: '' }) as unknown as Express.Multer.File;
    /** 立项申请表正文（人与事项均为虚构）：够长（超过 50 字）才不被 extractFileText 当成稀疏文本转去 OCR */
    const TEXT = [
      '采购立项申请表',
      '需求申请人：测试甲',
      '需求部门：测试部',
      '申请采购事项名称：测试设备采购',
      '申请立项事由：因测试需要，采购测试设备一批。',
      '对供方的主要要求：1. 具备相应资质；2. 按期交付。',
      '采购预算价格(元)：250000.00',
      '采购类别：其他',
      '拟采购方式：谈判采购',
      '采购组织形式：自行招标',
      '是否属于 是 年度预算',
      '日期 2026-03-18',
    ].join('\n');
    /** extract-initiation 响应里 fields 的键——原正则提取的返回键，一个不能少、不能改名 */
    const OLD_KEYS = [
      'requesterName', 'requesterDepartment', 'procurementTitle', 'procurementMethod', 'procurementCategory',
      'procurementOrganizationForm', 'budgetAmount', 'isAnnualBudget', 'projectReason', 'supplierRequirements', 'initiationDate',
    ];
    /** 模型提取结果的替身：没给条目的字段一律未取到（统一提取服务对每个字段都有键） */
    const reply = (entries: Record<string, Partial<ExtractedFieldValue>> = {}) =>
      Object.fromEntries(OLD_KEYS.map((k) => [k, { value: null, provenance: 'none', ...entries[k] }])) as Record<string, ExtractedFieldValue>;
    /** 一份各出处都有的提取结果：预算、类别、供方要求三项留着未取到 */
    const MIXED = reply({
      requesterName: { value: '测试甲', provenance: 'verbatim', quote: '需求申请人：测试甲' },
      requesterDepartment: { value: '测试部', provenance: 'verbatim', quote: '需求部门：测试部' },
      procurementTitle: { value: '测试设备采购', provenance: 'verbatim', quote: '申请采购事项名称：测试设备采购' },
      procurementMethod: { value: '谈判采购', provenance: 'inferred', note: '按事由里的「采购测试设备一批」推断' },
      procurementOrganizationForm: { value: '自行招标', provenance: 'verbatim', quote: '采购组织形式：自行招标' },
      isAnnualBudget: { value: '是', provenance: 'verbatim', quote: '是否属于 是 年度预算' },
      projectReason: { value: '因测试需要，采购测试设备一批。', provenance: 'verbatim', quote: '申请立项事由：因测试需要，采购测试设备一批。' },
      initiationDate: { value: '2026年3月18日', provenance: 'normalized', note: '「2026-03-18」写成规范日期' },
    });
    const upload = (service: ProjectManagementService) => service.extractInitiationFromUploadedFile(FILE(Buffer.from('hello')), 'u-1');

    beforeEach(() => {
      // 提取沿途的正常日志不刷进测试输出；断言日志的用例自己再收集
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('字段集与原返回键一一对应：11 个键，不改名、不增减', () => {
      expect(INITIATION_FIELD_SPECS.map((s) => s.name)).toEqual(OLD_KEYS);
    });

    it.each([
      ['budgetAmount', 'number'],
      ['initiationDate', 'date'],
      ['isAnnualBudget', 'string'],
    ] as const)('字段类型：%s 声明为 %s', (name, type) => {
      expect(INITIATION_FIELD_SPECS.find((s) => s.name === name)?.type).toBe(type);
    });

    // 真模型冒烟实录（2026-12-29）：要点只写「照原文的写法输出」时，「谈判采购 询比采购 竞价采购」三个选项并列、
    // 取文丢了勾选标记的那一栏被整行照抄成了值（原正则时期这里是故意留空的已知陷阱）；写明「看不出填 null」后回 null
    it.each(['procurementMethod', 'procurementCategory', 'procurementOrganizationForm', 'isAnnualBudget'])(
      '限定选项的字段 %s：要点写明看不出选了哪项时填 null',
      (name) => {
        expect(INITIATION_FIELD_SPECS.find((s) => s.name === name)?.hint ?? '').toMatch(/填 null/);
      },
    );

    it('提取走统一提取服务：正文取自附件，带立项字段集、上下文「立项申请表」与 120 秒超时', async () => {
      const { service, documentParser, aiFieldExtract } = makeService();
      documentParser.parse.mockResolvedValue(TEXT);
      const extract = jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue(reply());

      await upload(service);

      expect(extract).toHaveBeenCalledTimes(1);
      expect(extract).toHaveBeenCalledWith(TEXT, INITIATION_FIELD_SPECS, { context: '立项申请表', timeoutMs: 120_000 });
    });

    it('模型结果折平成 fields：文本照原值，预算转数字、年度预算「是/否」转布尔、立项日期补零成 YYYY-MM-DD；键与顺序同原返回', async () => {
      const { service, prisma, documentParser, aiFieldExtract } = makeService();
      prisma.attachment.create.mockResolvedValue({ id: 'stg-1', fileName: '立项申请表.txt', mimeType: 'text/plain', fileSize: 5 });
      documentParser.parse.mockResolvedValue(TEXT);
      jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
        ...MIXED,
        procurementCategory: { value: '其他', provenance: 'verbatim', quote: '采购类别：其他' },
        budgetAmount: { value: '250000.00', provenance: 'normalized', note: '去掉小数位与单位' },
        supplierRequirements: { value: '1. 具备相应资质；2. 按期交付。', provenance: 'verbatim', quote: '对供方的主要要求：1. 具备相应资质；2. 按期交付。' },
      });

      const result = await upload(service);

      expect(Object.keys(result.fields)).toEqual(OLD_KEYS);
      expect(result.fields).toEqual({
        requesterName: '测试甲',
        requesterDepartment: '测试部',
        procurementTitle: '测试设备采购',
        procurementMethod: '谈判采购',
        procurementCategory: '其他',
        procurementOrganizationForm: '自行招标',
        budgetAmount: 250000,
        isAnnualBudget: true,
        projectReason: '因测试需要，采购测试设备一批。',
        supplierRequirements: '1. 具备相应资质；2. 按期交付。',
        initiationDate: '2026-03-18',
      });
      // 响应体的另两个键不变
      expect(result.attachment).toEqual(expect.objectContaining({ fileName: '立项申请表.txt' }));
      expect(result.extractedText).toBe(TEXT);
    });

    it('AI 全部未取到：fields 的 11 个键各值为 null（不是空串、0 或 false），上传照常返回、暂存行照建', async () => {
      const { service, prisma, documentParser, aiFieldExtract } = makeService();
      prisma.attachment.create.mockResolvedValue({ id: 'stg-9', fileName: '立项申请表.txt', mimeType: 'text/plain', fileSize: 5 });
      documentParser.parse.mockResolvedValue(TEXT);
      jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue(reply());

      const result = await upload(service);

      expect(Object.keys(result.fields)).toEqual(OLD_KEYS);
      expect(result.fields).toEqual(Object.fromEntries(OLD_KEYS.map((k) => [k, null])));
      expect(prisma.attachment.create).toHaveBeenCalledTimes(1);
      expect(result.attachment).toEqual({ id: 'stg-9', fileName: '立项申请表.txt', mimeType: 'text/plain', fileSize: 5 });
    });

    it('取到的与未取到的并存：取到的照原值，未取到的为 null', async () => {
      const { service, documentParser, aiFieldExtract } = makeService();
      documentParser.parse.mockResolvedValue(TEXT);
      jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue(MIXED);

      const result = await upload(service);

      expect(result.fields).toMatchObject({
        requesterName: '测试甲',
        procurementMethod: '谈判采购',
        isAnnualBudget: true,
        initiationDate: '2026-03-18',
        procurementCategory: null,
        budgetAmount: null,
        supplierRequirements: null,
      });
    });

    it('fieldProvenance 逐字段透出出处：quote、note 给了才带，未取到的只有 provenance', async () => {
      const { service, documentParser, aiFieldExtract } = makeService();
      documentParser.parse.mockResolvedValue(TEXT);
      jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue(MIXED);

      const { fieldProvenance } = await upload(service);

      expect(Object.keys(fieldProvenance)).toEqual(OLD_KEYS);
      // toStrictEqual：toEqual 会忽略值为 undefined 的键，守不住「留空的不带键」
      expect(fieldProvenance).toStrictEqual({
        requesterName: { provenance: 'verbatim', quote: '需求申请人：测试甲' },
        requesterDepartment: { provenance: 'verbatim', quote: '需求部门：测试部' },
        procurementTitle: { provenance: 'verbatim', quote: '申请采购事项名称：测试设备采购' },
        procurementMethod: { provenance: 'inferred', note: '按事由里的「采购测试设备一批」推断' },
        procurementCategory: { provenance: 'none' },
        procurementOrganizationForm: { provenance: 'verbatim', quote: '采购组织形式：自行招标' },
        budgetAmount: { provenance: 'none' },
        isAnnualBudget: { provenance: 'verbatim', quote: '是否属于 是 年度预算' },
        projectReason: { provenance: 'verbatim', quote: '申请立项事由：因测试需要，采购测试设备一批。' },
        supplierRequirements: { provenance: 'none' },
        initiationDate: { provenance: 'normalized', note: '「2026-03-18」写成规范日期' },
      });
    });

    it('fieldProvenance 里 quote 截到 500 字、note 截到 300 字（只截不判）；没超长的原样', async () => {
      const { service, documentParser, aiFieldExtract } = makeService();
      documentParser.parse.mockResolvedValue(TEXT);
      jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue(reply({
        projectReason: { value: '甲', provenance: 'verbatim', quote: '引'.repeat(600), note: '注'.repeat(400) },
        supplierRequirements: { value: '乙', provenance: 'verbatim', quote: '引'.repeat(500), note: '注'.repeat(300) },
      }));

      const { fieldProvenance } = await upload(service);

      expect(fieldProvenance.projectReason).toStrictEqual({ provenance: 'verbatim', quote: '引'.repeat(500), note: '注'.repeat(300) });
      expect(fieldProvenance.supplierRequirements).toStrictEqual({ provenance: 'verbatim', quote: '引'.repeat(500), note: '注'.repeat(300) });
    });

    it.each([
      ['250000', 250000],
      ['250000.00', 250000],
      ['+120.5', 120.5],
      ['.5', 0.5],
      ['0', 0],
      ['abc', null],
      ['Infinity', null],
      ['', null],
    ])('预算 %s → %s（不是有限数就丢弃）', async (value, expected) => {
      const { service, documentParser, aiFieldExtract } = makeService();
      documentParser.parse.mockResolvedValue(TEXT);
      jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue(reply({
        budgetAmount: { value: value === '' ? null : value, provenance: value === '' ? 'none' : 'normalized', note: '换算' },
      }));

      const { fields } = await upload(service);

      expect(fields.budgetAmount).toBe(expected);
    });

    it.each([
      ['是', true],
      [' 否 ', false],
      ['属于', null],
      ['是（2026 年度预算内）', null],
    ])('年度预算 %s → %s（只认「是」「否」，别的不猜）', async (value, expected) => {
      const { service, documentParser, aiFieldExtract } = makeService();
      documentParser.parse.mockResolvedValue(TEXT);
      jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue(reply({
        isAnnualBudget: { value, provenance: 'verbatim', quote: '是否属于年度预算' },
      }));

      const { fields } = await upload(service);

      expect(fields.isAnnualBudget).toBe(expected);
    });

    it.each([
      ['2026年7月25日', '2026-07-25'],
      ['2026-07-05', '2026-07-05'],
      ['2026/7/5 下午三点半', '2026-07-05'],
      ['2026.07.05', '2026-07-05'],
      ['工期 30 天，2026-07-25 开工', '2026-07-25'],
      ['2026年7月25日14:30', '2026-07-25'],
      ['2026年13月40日', null],
      ['2026-02-30', null],
      ['2026-00-10', null],
      ['待定', null],
    ])('立项日期 %s → %s（只取年月日、补零；不是日历上的一天不写）', async (value, expected) => {
      const { service, documentParser, aiFieldExtract } = makeService();
      documentParser.parse.mockResolvedValue(TEXT);
      jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue(reply({
        initiationDate: { value, provenance: 'normalized', note: '归一成规范日期' },
      }));

      const { fields } = await upload(service);

      expect(fields.initiationDate).toBe(expected);
    });

    it('空正文：统一提取服务不调模型，fields 全部 null，上传照常返回', async () => {
      const { service, prisma, documentParser, aiFieldExtract, extractLlm } = makeService();
      prisma.attachment.create.mockResolvedValue({ id: 'stg-8', fileName: '立项申请表.txt', mimeType: 'text/plain', fileSize: 5 });
      documentParser.parse.mockResolvedValue('');
      documentParser.parseWithOcr.mockResolvedValue('');
      const extract = jest.spyOn(aiFieldExtract, 'extractFieldsWithAi');

      const result = await upload(service);

      expect(extract).toHaveBeenCalledWith('', INITIATION_FIELD_SPECS, { context: '立项申请表', timeoutMs: 120_000 });
      expect(extractLlm.chatJson).not.toHaveBeenCalled();
      expect(result.fields).toEqual(Object.fromEntries(OLD_KEYS.map((k) => [k, null])));
      expect(Object.values(result.fieldProvenance).every((p) => p.provenance === 'none')).toBe(true);
    });

    it('统一提取服务抛错（它承诺不抛，这是契约之外的情形）：各字段按未取到，上传不报错，记一条告警', async () => {
      const { service, prisma, documentParser, aiFieldExtract } = makeService();
      prisma.attachment.create.mockResolvedValue({ id: 'stg-7', fileName: '立项申请表.txt', mimeType: 'text/plain', fileSize: 5 });
      documentParser.parse.mockResolvedValue(TEXT);
      jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockRejectedValue(new Error('boom'));
      const warnings: string[] = [];
      jest.spyOn(Logger.prototype, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(' ')); });

      const result = await upload(service);

      expect(result.fields).toEqual(Object.fromEntries(OLD_KEYS.map((k) => [k, null])));
      expect(Object.keys(result.fieldProvenance)).toEqual(OLD_KEYS);
      expect(warnings.some((w) => w.includes('立项字段提取出错') && w.includes('boom'))).toBe(true);
    });

    it('日志一行按出处计数', async () => {
      const { service, documentParser, aiFieldExtract } = makeService();
      documentParser.parse.mockResolvedValue(TEXT);
      jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue(MIXED);
      const logs: string[] = [];
      jest.spyOn(Logger.prototype, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });

      await upload(service);

      // MIXED：逐字摘录 6（申请人、部门、事项名称、组织形式、年度预算、事由）、构建 1（采购方式）、归一 1（立项日期）、未取到 3
      expect(logs.filter((l) => l.includes('[INITIATION][AI]'))).toEqual([
        '[INITIATION][AI] 11 字段：verbatim x 6, normalized x 1, inferred x 1, none x 3',
      ]);
    });

    it('取到了但换算不成立的值按未取到，并记告警点名字段', async () => {
      const { service, documentParser, aiFieldExtract } = makeService();
      documentParser.parse.mockResolvedValue(TEXT);
      jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue(reply({
        budgetAmount: { value: 'abc', provenance: 'normalized', note: '换算' },
        isAnnualBudget: { value: '属于', provenance: 'verbatim', quote: '是否属于年度预算' },
        initiationDate: { value: '2026年13月40日', provenance: 'normalized', note: '归一' },
        requesterName: { value: '测试甲', provenance: 'verbatim', quote: '需求申请人：测试甲' },
      }));
      const warnings: string[] = [];
      jest.spyOn(Logger.prototype, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(' ')); });

      const { fields } = await upload(service);

      expect(fields).toMatchObject({ budgetAmount: null, isAnnualBudget: null, initiationDate: null, requesterName: '测试甲' });
      const dropped = warnings.filter((w) => w.includes('按未取到'));
      expect(dropped).toHaveLength(1);
      for (const name of ['budgetAmount', 'isAnnualBudget', 'initiationDate']) expect(dropped[0]).toContain(name);
      expect(dropped[0]).not.toContain('requesterName');
    });
  });

  describe('采购需求提取走 AI（2026-12-29 AI 权威化第 14 处：创建向导的 extract-demand）', () => {
    const FILE = (buf: Buffer) =>
      ({ originalname: '采购需求申请表.txt', buffer: buf, mimetype: 'text/plain', size: buf.length, fieldname: 'file', encoding: '7bit', stream: null, destination: '', filename: '', path: '' }) as unknown as Express.Multer.File;
    /** 采购需求申请表正文（人与事项均为虚构），够长才不被 extractFileText 当成稀疏文本转去 OCR */
    const TEXT = [
      '采购需求申请表',
      '需求申请人：测试庚',
      '需求部门：测试部',
      '申请采购事项名称：测试设备采购',
      '所属项目/合同及编号：示例工程/示例合同（2026）1号',
      '申请立项事由：因测试需要，采购测试设备一批。',
      '对供方的主要要求：1. 具备相应资质；2. 按期交付。',
      '采购预算价格(元)：250000.00',
      '采购类别：其他',
    ].join('\n');
    /** extract-demand 响应里 fields 的键——原正则提取的返回键（含两个中文键），一个不能少、不能改名 */
    const OLD_KEYS = [
      'requesterName', 'requesterDepartment', 'procurementTitle', 'projectReason', 'supplierRequirements',
      'budgetAmount', 'procurementCategory', 'procurementMethod', '所属项目', '合同及编号',
    ];
    const reply = (entries: Record<string, Partial<ExtractedFieldValue>> = {}) =>
      Object.fromEntries(OLD_KEYS.map((k) => [k, { value: null, provenance: 'none', ...entries[k] }])) as Record<string, ExtractedFieldValue>;
    /** 各出处都有的一份：预算、采购方式、合同及编号未取到 */
    const MIXED = reply({
      requesterName: { value: '测试庚', provenance: 'verbatim', quote: '需求申请人：测试庚' },
      requesterDepartment: { value: '测试部', provenance: 'verbatim', quote: '需求部门：测试部' },
      procurementTitle: { value: '测试设备采购', provenance: 'verbatim', quote: '申请采购事项名称：测试设备采购' },
      projectReason: { value: '因测试需要，采购测试设备一批。', provenance: 'verbatim', quote: '申请立项事由：因测试需要，采购测试设备一批。' },
      supplierRequirements: { value: '1. 具备相应资质；2. 按期交付。', provenance: 'verbatim', quote: '对供方的主要要求：1. 具备相应资质；2. 按期交付。' },
      procurementCategory: { value: '其他', provenance: 'inferred', note: '「采购类别」一栏的勾选标记取文丢失，按表头分类解释与事项性质推断' },
      所属项目: { value: '示例工程', provenance: 'verbatim', quote: '所属项目/合同及编号：示例工程/示例合同（2026）1号' },
    });
    const upload = (service: ProjectManagementService) => service.extractDemandFromUploadedFile(FILE(Buffer.from('hello')), 'u-1');

    beforeEach(() => {
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('字段集与原返回键一一对应：10 个键（含「所属项目」「合同及编号」两个中文键），不改名、不增减', () => {
      expect(DEMAND_FIELD_SPECS.map((s) => s.name)).toEqual(OLD_KEYS);
    });

    it.each([
      ['budgetAmount', 'number'],
      ['合同及编号', 'string'],
      ['所属项目', 'string'],
      ['projectReason', 'text'],
    ] as const)('字段类型：%s 声明为 %s（编号类不声明 number）', (name, type) => {
      expect(DEMAND_FIELD_SPECS.find((s) => s.name === name)?.type).toBe(type);
    });

    it.each(['procurementCategory', 'procurementMethod'])('限定选项的字段 %s：要点写明看不出时填 null', (name) => {
      expect(DEMAND_FIELD_SPECS.find((s) => s.name === name)?.hint ?? '').toMatch(/填 null/);
    });

    it('「所属项目」「合同及编号」的要点写明没有斜杠时按括号分（真实版式：项目名（合同编号））', () => {
      // 真实版式冒烟实录（2026-12-29）：值写成「××工程勘察设计（××市场〔2025〕103号）」、没有斜杠——
      // 原正则整串当项目名、合同编号留空；模型自己按括号拆对了，写进要点稳住
      expect(DEMAND_FIELD_SPECS.find((s) => s.name === '所属项目')?.hint).toMatch(/没有斜杠时[^；]*括号/);
      expect(DEMAND_FIELD_SPECS.find((s) => s.name === '合同及编号')?.hint).toMatch(/括号/);
    });

    it('提取走统一提取服务：正文取自附件，带需求字段集、上下文「采购需求申请表」与 120 秒超时', async () => {
      const { service, documentParser, aiFieldExtract } = makeService();
      documentParser.parse.mockResolvedValue(TEXT);
      const extract = jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue(reply());

      await upload(service);

      expect(extract).toHaveBeenCalledTimes(1);
      expect(extract).toHaveBeenCalledWith(TEXT, DEMAND_FIELD_SPECS, { context: '采购需求申请表', timeoutMs: 120_000 });
    });

    it('模型结果折平成 fields：文本照原值（中文键也照原键名）、预算转数字；键与顺序同原返回', async () => {
      const { service, prisma, documentParser, aiFieldExtract } = makeService();
      prisma.attachment.create.mockResolvedValue({ id: 'stg-1', fileName: '采购需求申请表.txt', mimeType: 'text/plain', fileSize: 5 });
      documentParser.parse.mockResolvedValue(TEXT);
      jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
        ...MIXED,
        budgetAmount: { value: '250000.00', provenance: 'normalized', note: '去掉小数位' },
        procurementMethod: { value: null, provenance: 'none' },
        合同及编号: { value: '示例合同（2026）1号', provenance: 'verbatim', quote: '所属项目/合同及编号：示例工程/示例合同（2026）1号' },
      });

      const result = await upload(service);

      expect(Object.keys(result.fields)).toEqual(OLD_KEYS);
      expect(result.fields).toEqual({
        requesterName: '测试庚',
        requesterDepartment: '测试部',
        procurementTitle: '测试设备采购',
        projectReason: '因测试需要，采购测试设备一批。',
        supplierRequirements: '1. 具备相应资质；2. 按期交付。',
        budgetAmount: 250000,
        procurementCategory: '其他',
        procurementMethod: null,
        所属项目: '示例工程',
        合同及编号: '示例合同（2026）1号',
      });
      expect(result.extractedText).toBe(TEXT);
      expect(result.attachment).toEqual(expect.objectContaining({ fileName: '采购需求申请表.txt' }));
    });

    it('AI 全部未取到：fields 的 10 个键各值为 null（不是空串或 0），上传照常返回、暂存行照建', async () => {
      const { service, prisma, documentParser, aiFieldExtract } = makeService();
      prisma.attachment.create.mockResolvedValue({ id: 'stg-9', fileName: '采购需求申请表.txt', mimeType: 'text/plain', fileSize: 5 });
      documentParser.parse.mockResolvedValue(TEXT);
      jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue(reply());

      const result = await upload(service);

      expect(Object.keys(result.fields)).toEqual(OLD_KEYS);
      expect(result.fields).toEqual(Object.fromEntries(OLD_KEYS.map((k) => [k, null])));
      expect(prisma.attachment.create).toHaveBeenCalledTimes(1);
      expect(result.attachment).toEqual({ id: 'stg-9', fileName: '采购需求申请表.txt', mimeType: 'text/plain', fileSize: 5 });
    });

    it('fieldProvenance 逐字段透出出处（同立项：quote、note 给了才带，未取到的只有 provenance）', async () => {
      const { service, documentParser, aiFieldExtract } = makeService();
      documentParser.parse.mockResolvedValue(TEXT);
      jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue(MIXED);

      const { fieldProvenance } = await upload(service);

      expect(Object.keys(fieldProvenance)).toEqual(OLD_KEYS);
      expect(fieldProvenance).toStrictEqual({
        requesterName: { provenance: 'verbatim', quote: '需求申请人：测试庚' },
        requesterDepartment: { provenance: 'verbatim', quote: '需求部门：测试部' },
        procurementTitle: { provenance: 'verbatim', quote: '申请采购事项名称：测试设备采购' },
        projectReason: { provenance: 'verbatim', quote: '申请立项事由：因测试需要，采购测试设备一批。' },
        supplierRequirements: { provenance: 'verbatim', quote: '对供方的主要要求：1. 具备相应资质；2. 按期交付。' },
        budgetAmount: { provenance: 'none' },
        procurementCategory: { provenance: 'inferred', note: '「采购类别」一栏的勾选标记取文丢失，按表头分类解释与事项性质推断' },
        procurementMethod: { provenance: 'none' },
        所属项目: { provenance: 'verbatim', quote: '所属项目/合同及编号：示例工程/示例合同（2026）1号' },
        合同及编号: { provenance: 'none' },
      });
    });

    it.each([
      ['346966.16', 346966.16],
      ['0', 0],
      ['abc', null],
      ['Infinity', null],
    ])('预算 %s → %s（不是有限数就丢弃）', async (value, expected) => {
      const { service, documentParser, aiFieldExtract } = makeService();
      documentParser.parse.mockResolvedValue(TEXT);
      jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue(reply({
        budgetAmount: { value: value, provenance: 'normalized', note: '换算' },
      }));

      const { fields } = await upload(service);

      expect(fields.budgetAmount).toBe(expected);
    });

    it('空正文：统一提取服务不调模型，fields 全部 null，上传照常返回', async () => {
      const { service, prisma, documentParser, aiFieldExtract, extractLlm } = makeService();
      prisma.attachment.create.mockResolvedValue({ id: 'stg-8', fileName: '采购需求申请表.txt', mimeType: 'text/plain', fileSize: 5 });
      documentParser.parse.mockResolvedValue('');
      documentParser.parseWithOcr.mockResolvedValue('');
      const extract = jest.spyOn(aiFieldExtract, 'extractFieldsWithAi');

      const result = await upload(service);

      expect(extract).toHaveBeenCalledWith('', DEMAND_FIELD_SPECS, { context: '采购需求申请表', timeoutMs: 120_000 });
      expect(extractLlm.chatJson).not.toHaveBeenCalled();
      expect(result.fields).toEqual(Object.fromEntries(OLD_KEYS.map((k) => [k, null])));
    });

    it('统一提取服务抛错（契约之外的情形）：各字段按未取到，上传不报错，记一条告警', async () => {
      const { service, prisma, documentParser, aiFieldExtract } = makeService();
      prisma.attachment.create.mockResolvedValue({ id: 'stg-7', fileName: '采购需求申请表.txt', mimeType: 'text/plain', fileSize: 5 });
      documentParser.parse.mockResolvedValue(TEXT);
      jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockRejectedValue(new Error('boom'));
      const warnings: string[] = [];
      jest.spyOn(Logger.prototype, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(' ')); });

      const result = await upload(service);

      expect(result.fields).toEqual(Object.fromEntries(OLD_KEYS.map((k) => [k, null])));
      expect(Object.keys(result.fieldProvenance)).toEqual(OLD_KEYS);
      expect(warnings.some((w) => w.includes('采购需求字段提取出错') && w.includes('boom'))).toBe(true);
    });

    it('日志一行按出处计数；换算不成立的字段另记告警', async () => {
      const { service, documentParser, aiFieldExtract } = makeService();
      documentParser.parse.mockResolvedValue(TEXT);
      jest.spyOn(aiFieldExtract, 'extractFieldsWithAi').mockResolvedValue({
        ...MIXED,
        budgetAmount: { value: 'abc', provenance: 'normalized', note: '换算' },
      });
      const logs: string[] = [];
      jest.spyOn(Logger.prototype, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
      const warnings: string[] = [];
      jest.spyOn(Logger.prototype, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(' ')); });

      await upload(service);

      // MIXED 是逐字摘录 6、构建 1、未取到 3；预算那一项这里换成了一个值（归一，但换算不成立）——未取到 2
      expect(logs.filter((l) => l.includes('[DEMAND][AI]'))).toEqual([
        '[DEMAND][AI] 10 字段：verbatim x 6, normalized x 1, inferred x 1, none x 2',
      ]);
      expect(warnings.filter((w) => w.includes('按未取到'))).toEqual(['[DEMAND][AI] 模型取到了值但换算不成立，按未取到：budgetAmount']);
    });
  });

  describe('立项时间回显按本地日期（2026-12-29 审查修复轮）', () => {
    it('归档详情降级组装：「立项时间」是库里那一天，不按 UTC 截（+08:00 宿主上本地零点存值曾显示成前一天）', () => {
      // 改进程时区再还原：与公告 sunshine-change-push 等用例同一个做法
      const setTz = require('node:vm').runInThisContext as (code: string) => unknown;
      const origTz = setTz('process.env.TZ') as string | undefined;
      try {
        for (const tz of ['Asia/Shanghai', 'UTC']) {
          setTz(`process.env.TZ = ${JSON.stringify(tz)}`);
          const { service } = makeService();
          const build = (service as unknown as { buildFallbackArchiveDetail: (pmItem: unknown) => { extractedInfo: Record<string, string> } }).buildFallbackArchiveDetail;

          const detail = build({ id: 'pm-1', title: '测试项目', initiationDate: new Date('2026-03-18T00:00:00'), stages: [] });

          // 库里存的是本地零点 2026-03-18T00:00:00，详情里也得是 3 月 18 日
          expect(detail.extractedInfo['立项时间']).toBe('2026-03-18');
        }
      } finally {
        setTz(origTz === undefined ? 'delete process.env.TZ' : `process.env.TZ = ${JSON.stringify(origTz)}`);
      }
    });
  });

  describe('归档路径清洗（审计第 2 处：封 N5-1、N5-3，顺带 N5-2）', () => {
    const real = jest.requireActual('node:fs/promises') as typeof import('node:fs/promises');
    const HOME = process.cwd();
    const ARCHIVED_AT = new Date('2026-12-02T10:00:00+08:00');
    let tmp: string;
    let monthDir: string;
    /** 进这组用例前清掉 NAS_PATH、出去时还原：末尾两条用例自己把它指到真实存在的目录上 */
    let prevNas: string | undefined;
    const exists = (p: string) => real.access(p).then(() => true, () => false);
    /** 归档要走真实的建目录、写文件、拷贝 */
    const useRealFs = () => {
      (mkdir as jest.Mock).mockImplementation(real.mkdir);
      (writeFile as jest.Mock).mockImplementation(real.writeFile);
      (readFile as jest.Mock).mockImplementation(real.readFile);
    };
    const STAGE = { id: 'st-1', stageKey: 'TENDER_DOCUMENT', stageName: '采购文件', stageOrder: 1, round: 1, status: 'COMPLETED' };
    const archivedItem = (over: Record<string, unknown> = {}) => ({
      id: 'pm-b', title: '同名项目', projectCode: 'GB-B', archivedAt: ARCHIVED_AT, archiveHook: 'ARCHIVE-B', departmentNumber: null, currentRound: 1,
      stages: [{ ...STAGE, attachments: [{ id: 'att-b', fileName: '采购文件.pdf', mimeType: 'application/pdf', fileSize: 6 }] }],
      ...over,
    });
    /** 这组用例要真读写文件；归档详情还会顺带查评分段——假库里没有开评标项目的模型，这里补上（查不到即无评分段） */
    const makeArchiveService = () => {
      const ctx = makeService();
      useRealFs();
      ctx.prisma.projectManagementItem.findFirst = jest.fn();
      ctx.prisma.bidProject = { findFirst: jest.fn().mockResolvedValue(null) };
      return ctx;
    };
    type ArchiveRunner = { generateArchiveFiles: (project: any, stages: any[], archivedAt: Date, archiveHook: string) => Promise<void> };
    const generate = (service: unknown, project: Record<string, unknown>, stages: any[], hook: string) =>
      (service as ArchiveRunner).generateArchiveFiles(project, stages, ARCHIVED_AT, hook);
    /** serveArchiveFile 直接往响应里灌流：用可写流收下来，等它写完；响应头一并带回（Task 6 要断言 nosniff） */
    const collect = (run: (res: unknown) => Promise<void>) => {
      const chunks: Buffer[] = [];
      const res = Object.assign(new Writable({ write(c, _enc, cb) { chunks.push(Buffer.from(c)); cb(); } }), { setHeader: jest.fn() });
      const finished = new Promise<void>((resolveDone) => res.on('finish', resolveDone));
      return run(res).then(() => finished).then(() => ({ body: Buffer.concat(chunks).toString('utf8'), headers: (res.setHeader as jest.Mock).mock.calls }));
    };
    /** 同月归档的两个同名项目：写入侧先归档的占着「同名项目」，后归档的落「同名项目（2）」（后缀从 2 起） */
    const seedArchives = async () => {
      await real.mkdir(join(monthDir, '同名项目/1.采购文件'), { recursive: true });
      await real.mkdir(join(monthDir, '同名项目（2）/1.采购文件'), { recursive: true });
      await real.writeFile(join(monthDir, '同名项目/项目归档说明.txt'), '归档标识：ARCHIVE-A\n');
      await real.writeFile(join(monthDir, '同名项目（2）/项目归档说明.txt'), '归档标识：ARCHIVE-B\n');
      await real.writeFile(join(monthDir, '同名项目/1.采购文件/采购文件.pdf'), 'A-FILE');
      await real.writeFile(join(monthDir, '同名项目（2）/1.采购文件/采购文件.pdf'), 'B-FILE');
    };

    beforeEach(async () => {
      // macOS 上 tmpdir()（/var/folders/…）经 process.chdir 后 process.cwd() 归一成
      // /private/var/…——服务端路径从 cwd 出、期望值从 tmp 串出，两边对不上（CI 的
      // Linux /tmp 无符号链接恒绿、本地恒红的假信号）。建临时目录前先 realpath 同源。
      tmp = await real.mkdtemp(join(await real.realpath(tmpdir()), 'pmi-archive-'));
      process.chdir(tmp);
      prevNas = process.env.NAS_PATH;
      delete process.env.NAS_PATH;
      await real.mkdir(resolve(tmp, 'uploads/project-management'), { recursive: true });
      monthDir = resolve(tmp, 'uploads/archive', `${ARCHIVED_AT.getFullYear()}年${String(ARCHIVED_AT.getMonth() + 1).padStart(2, '0')}月`);
    });
    afterEach(async () => {
      if (prevNas === undefined) delete process.env.NAS_PATH;
      else process.env.NAS_PATH = prevNas;
      process.chdir(HOME);
      await real.rm(tmp, { recursive: true, force: true });
    });

    it('标题 ../../x、附件名 a/../../b：归档目录与文件都落在当月归档目录之内', async () => {
      const { service } = makeArchiveService();
      const src = resolve(tmp, 'uploads/project-management/1-src.pdf');
      await real.writeFile(src, 'SRC');
      jest.spyOn(service as unknown as { ensureAttachmentLocal: (k: string) => Promise<string | null> }, 'ensureAttachmentLocal').mockResolvedValue(src);

      await generate(
        service,
        { id: 'pm-x', title: '../../x', projectCode: 'GB-X', requesterName: '张三', requesterDepartment: '采购中心', procurementMethod: '询比采购', procurementCategory: '货物', budgetAmount: 1, projectReason: '', supplierRequirements: '', initiationDate: null, demandProject: '', contractNumber: '', departmentNumber: '' },
        [{ ...STAGE, attachments: [{ fileName: 'a/../../b', objectKey: 'project-management/1-src.pdf' }] }],
        'ARCHIVE-pm-x-1',
      );

      // 修复前：目录是 join(当月目录, '../../x') = uploads/x；文件是 join(阶段目录, 'a/../../b') = uploads/x/b
      expect(await exists(resolve(tmp, 'uploads/x'))).toBe(false);
      expect(await real.readFile(resolve(monthDir, 'x', '1.采购文件', 'b'), 'utf8')).toBe('SRC');
      expect(await real.readFile(resolve(monthDir, 'x', '项目归档说明.txt'), 'utf8')).toContain('归档标识：ARCHIVE-pm-x-1');
    });

    it('归档后取得回：标题带 ../../ 的项目，取件按归档钩子在当月归档目录里找到它（写入侧与读侧用同一套名字）', async () => {
      const { service, prisma } = makeArchiveService();
      const src = resolve(tmp, 'uploads/project-management/1-src.pdf');
      await real.writeFile(src, 'SRC');
      jest.spyOn(service as unknown as { ensureAttachmentLocal: (k: string) => Promise<string | null> }, 'ensureAttachmentLocal').mockResolvedValue(src);
      await generate(
        service,
        { id: 'pm-x', title: '../../x', projectCode: 'GB-X' },
        [{ ...STAGE, attachments: [{ fileName: 'a/../../b', objectKey: 'project-management/1-src.pdf' }] }],
        'ARCHIVE-pm-x-1',
      );

      prisma.projectManagementItem.findFirst.mockResolvedValue(archivedItem({
        title: '../../x', archiveHook: 'ARCHIVE-pm-x-1',
        stages: [{ ...STAGE, attachments: [{ id: 'att-b', fileName: 'a/../../b', mimeType: 'text/plain', fileSize: 3 }] }],
      }));
      const { body } = await collect((res) => service.serveArchiveFile('round-x', 'TENDER_DOCUMENT', 0, res as never));

      expect(body).toBe('SRC');
    });

    it('同名项目同月归档两份：取件按归档钩子找目录，拿到的是自己那一份（N5-2）', async () => {
      await seedArchives();
      const { service, prisma } = makeArchiveService();
      prisma.projectManagementItem.findFirst.mockResolvedValue(archivedItem());

      const { body } = await collect((res) => service.serveArchiveFile('round-b', 'TENDER_DOCUMENT', 0, res as never));

      expect(body).toBe('B-FILE');
    });

    it('同名项目同月归档两份（真实写入）：取件按归档钩子各取各的——写入侧落的目录名读侧认得（N5-2）', async () => {
      const { service, prisma } = makeArchiveService();
      const sources: Record<string, string> = {};
      for (const id of ['a', 'b']) {
        sources[`project-management/${id}.pdf`] = resolve(tmp, `uploads/project-management/${id}.pdf`);
        await real.writeFile(sources[`project-management/${id}.pdf`], `${id.toUpperCase()}-REAL`);
      }
      jest.spyOn(service as unknown as { ensureAttachmentLocal: (k: string) => Promise<string | null> }, 'ensureAttachmentLocal')
        .mockImplementation(async (key) => sources[key] ?? null);
      for (const id of ['a', 'b']) {
        await generate(
          service,
          { id: `pm-${id}`, title: '同名项目', projectCode: `GB-${id.toUpperCase()}` },
          [{ ...STAGE, attachments: [{ fileName: '采购文件.pdf', objectKey: `project-management/${id}.pdf` }] }],
          `ARCHIVE-${id}`,
        );
      }

      for (const id of ['b', 'a']) {
        prisma.projectManagementItem.findFirst.mockResolvedValue(archivedItem({ archiveHook: `ARCHIVE-${id}` }));
        const { body } = await collect((res) => service.serveArchiveFile(`round-${id}`, 'TENDER_DOCUMENT', 0, res as never));
        expect(body).toBe(`${id.toUpperCase()}-REAL`);
      }
    });

    it('库里附件名是 ../../secret：取件 404，归档目录外的诱饵读不到（N5-3）', async () => {
      await seedArchives();
      // 修复前的取件路径是 join(项目目录, '1.采购文件', '../../secret') = 当月目录/secret
      await real.writeFile(join(monthDir, 'secret'), 'SECRET');
      const { service, prisma } = makeArchiveService();
      prisma.projectManagementItem.findFirst.mockResolvedValue(archivedItem({
        stages: [{ ...STAGE, attachments: [{ id: 'att-x', fileName: '../../secret', mimeType: 'text/plain', fileSize: 6 }] }],
      }));

      await expect(collect((res) => service.serveArchiveFile('round-b', 'TENDER_DOCUMENT', 0, res as never)))
        .rejects.toMatchObject({ status: 404 });
    });

    it('按原标题命名的存量归档目录仍能取到件：标题带斜杠的嵌套目录、没有归档钩子的旧目录', async () => {
      await real.mkdir(join(monthDir, '2026年水表/阀门采购/1.采购文件'), { recursive: true });
      await real.writeFile(join(monthDir, '2026年水表/阀门采购/项目归档说明.txt'), '归档标识：ARCHIVE-OLD\n');
      await real.writeFile(join(monthDir, '2026年水表/阀门采购/1.采购文件/采购文件.pdf'), 'LEGACY-FILE');
      const { service, prisma } = makeArchiveService();

      prisma.projectManagementItem.findFirst.mockResolvedValue(archivedItem({ title: '2026年水表/阀门采购', archiveHook: 'ARCHIVE-OLD' }));
      expect((await collect((res) => service.serveArchiveFile('round-old', 'TENDER_DOCUMENT', 0, res as never))).body).toBe('LEGACY-FILE');

      prisma.projectManagementItem.findFirst.mockResolvedValue(archivedItem({ title: '2026年水表/阀门采购', archiveHook: null }));
      expect((await collect((res) => service.serveArchiveFile('round-old', 'TENDER_DOCUMENT', 0, res as never))).body).toBe('LEGACY-FILE');
    });

    it('归档详情用同一个定位结果：第二个同名项目的详情指向它自己的目录', async () => {
      await seedArchives();
      const { service, prisma } = makeArchiveService();
      prisma.projectManagementItem.findFirst.mockResolvedValue(archivedItem());

      const detail = await service.getArchiveDetail('round-b') as unknown as { archiveDir: string | null; stages: Array<{ attachments: Array<{ filePath: string | null }> }> };

      expect(detail.archiveDir).toBe(join(monthDir, '同名项目（2）'));
      expect(detail.stages[0].attachments[0].filePath).toBe(join(monthDir, '同名项目（2）', '1.采购文件', '采购文件.pdf'));
    });

    it('归档详情里的文件路径用清洗后的文件名：库里是 ../../secret.pdf，路径落在阶段目录之内', async () => {
      await seedArchives();
      const { service, prisma } = makeArchiveService();
      prisma.projectManagementItem.findFirst.mockResolvedValue(archivedItem({
        stages: [{ ...STAGE, attachments: [{ id: 'att-y', fileName: '../../secret.pdf', mimeType: 'text/plain', fileSize: 6 }] }],
      }));

      const detail = await service.getArchiveDetail('round-b') as unknown as { stages: Array<{ attachments: Array<{ fileName: string; filePath: string | null }> }> };

      expect(detail.stages[0].attachments[0]).toMatchObject({
        fileName: '../../secret.pdf',
        filePath: join(monthDir, '同名项目（2）', '1.采购文件', 'secret.pdf'),
      });
    });

    it('归档取件的响应恒带 X-Content-Type-Options: nosniff', async () => {
      await seedArchives();
      const { service, prisma } = makeArchiveService();
      prisma.projectManagementItem.findFirst.mockResolvedValue(archivedItem());

      const { headers } = await collect((res) => service.serveArchiveFile('round-b', 'TENDER_DOCUMENT', 0, res as never));

      expect(headers).toContainEqual(['X-Content-Type-Options', 'nosniff']);
    });

    it('归档文件生成遇到键不合规的存量附件行：只跳过那一件并留一条警告，其余附件与说明文件照常生成', async () => {
      const { service } = makeArchiveService();
      await real.writeFile(resolve(tmp, 'uploads/project-management/1-good.pdf'), 'GOOD');
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      // 这一组只放了建目录、写、读三样真函数；这里要走真实的「本地有就读」，stat 也用真的，用完换回原来的桩
      const statMock = stat as jest.Mock;
      const prevStat = statMock.getMockImplementation();
      statMock.mockImplementation(real.stat);
      try {
        await expect(generate(
          service,
          { id: 'pm-bad', title: '带坏行', projectCode: 'GB-BAD' },
          [{ ...STAGE, attachments: [
            { id: 'att-bad', fileName: '坏行.pdf', objectKey: '../../.env' },
            { id: 'att-good', fileName: '好行.pdf', objectKey: 'project-management/1-good.pdf' },
          ] }],
          'ARCHIVE-pm-bad-1',
        )).resolves.toBeUndefined();

        // 修复前：这一件让整份归档文件生成抛错，好行与说明文件都没有
        expect(await exists(resolve(monthDir, '带坏行', '1.采购文件', '坏行.pdf'))).toBe(false);
        expect(await real.readFile(resolve(monthDir, '带坏行', '1.采购文件', '好行.pdf'), 'utf8')).toBe('GOOD');
        expect(await real.readFile(resolve(monthDir, '带坏行', '项目归档说明.txt'), 'utf8')).toContain('归档标识：ARCHIVE-pm-bad-1');
        const lines = warnSpy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('att-bad'));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('INVALID_OBJECT_KEY');
      } finally {
        statMock.mockImplementation(prevStat);
        warnSpy.mockRestore();
      }
    });

    it('取附件时出的别的错（不是键不合规）照旧让归档文件生成失败——磁盘坏了这类故障不能悄悄变成归档缺件', async () => {
      const { service } = makeArchiveService();
      jest.spyOn(service as unknown as { ensureAttachmentLocal: (k: string) => Promise<string | null> }, 'ensureAttachmentLocal')
        .mockRejectedValue(new Error('disk down'));

      await expect(generate(
        service,
        { id: 'pm-err', title: '磁盘故障', projectCode: 'GB-ERR' },
        [{ ...STAGE, attachments: [{ id: 'att-1', fileName: '采购文件.pdf', objectKey: 'project-management/1-src.pdf' }] }],
        'ARCHIVE-pm-err-1',
      )).rejects.toThrow('disk down');
    });

    // 归档目录的备份目录（原 NAS 备份）是历史遗留，2026-12-18 删掉：归档只落本地归档目录，取件也只认它。
    // 两条用例都把 NAS_PATH 指到真实存在的目录上——设了、而且指得到，也不生效
    it('归档只写本地归档目录：备份目录设了、而且真实存在，也不往里写', async () => {
      const { service } = makeArchiveService();
      const backupDir = join(tmp, 'backup-存在');
      await real.mkdir(backupDir, { recursive: true });
      process.env.NAS_PATH = backupDir;
      const src = resolve(tmp, 'uploads/project-management/1-src.pdf');
      await real.writeFile(src, 'SRC');
      jest.spyOn(service as unknown as { ensureAttachmentLocal: (k: string) => Promise<string | null> }, 'ensureAttachmentLocal').mockResolvedValue(src);

      await generate(
        service,
        { id: 'pm-local', title: '只落本地', projectCode: 'GB-LOCAL' },
        [{ ...STAGE, attachments: [{ fileName: '采购文件.pdf', objectKey: 'project-management/1-src.pdf' }] }],
        'ARCHIVE-pm-local-1',
      );

      expect(await real.readFile(resolve(monthDir, '只落本地', '1.采购文件', '采购文件.pdf'), 'utf8')).toBe('SRC');
      expect(await real.readFile(resolve(monthDir, '只落本地', '项目归档说明.txt'), 'utf8')).toContain('归档标识：ARCHIVE-pm-local-1');
      expect(await real.readdir(backupDir)).toEqual([]);
    });

    it('归档取件只认本地归档目录：归档只存在于备份目录时取不到', async () => {
      const backupDir = join(tmp, 'backup-有归档');
      process.env.NAS_PATH = backupDir;
      const backupProjectDir = join(backupDir, 'ProcurementData', basename(monthDir), '同名项目');
      await real.mkdir(join(backupProjectDir, '1.采购文件'), { recursive: true });
      await real.writeFile(join(backupProjectDir, '项目归档说明.txt'), '归档标识：ARCHIVE-B\n');
      await real.writeFile(join(backupProjectDir, '1.采购文件', '采购文件.pdf'), 'B-FILE');
      const { service, prisma } = makeArchiveService();
      prisma.projectManagementItem.findFirst.mockResolvedValue(archivedItem());

      await expect(collect((res) => service.serveArchiveFile('round-b', 'TENDER_DOCUMENT', 0, res as never)))
        .rejects.toMatchObject({ status: 404 });
    });
  });

  describe('附件下载按内容识别（审计第 2 处：封 N9-1）', () => {
    const ATT_ROW = (mimeType: string) => ({ id: 'att-1', fileName: 'x.pdf', objectKey: 'project-management/100-x.pdf', mimeType });
    const localHit = (buffer: Buffer) => {
      (stat as jest.Mock).mockResolvedValue({ isFile: () => true });
      (readFile as jest.Mock).mockResolvedValue(buffer);
    };

    it('库里写的是 text/html、内容是 PDF → application/pdf', async () => {
      const { service, prisma } = makeService();
      localHit(Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF'));
      prisma.attachment.findUnique.mockResolvedValue(ATT_ROW('text/html'));

      await expect(service.getAttachmentFile('att-1')).resolves.toMatchObject({ mimeType: 'application/pdf' });
    });

    it('认不出内容 → application/octet-stream，不认库里的声明类型', async () => {
      const { service, prisma } = makeService();
      localHit(Buffer.from('<script>alert(1)</script>'));
      prisma.attachment.findUnique.mockResolvedValue(ATT_ROW('application/pdf'));

      await expect(service.getAttachmentFile('att-1')).resolves.toMatchObject({ mimeType: 'application/octet-stream' });
    });

    it('空文件：不去读文件头，按 application/octet-stream 下发、长度 0', async () => {
      const { service, prisma } = makeService();
      localHit(Buffer.alloc(0));
      prisma.attachment.findUnique.mockResolvedValue(ATT_ROW('application/pdf'));

      await expect(service.getAttachmentFile('att-1')).resolves.toMatchObject({ mimeType: 'application/octet-stream', buffer: Buffer.alloc(0) });
    });
  });

  describe('公告字段 AI 提取提示词认新旧两个栏目名（术语基线第 8 节，2026-12-16）', () => {
    it('registrationMethod：提示词以「供应商资格条件及采购文件获取」为正名，并保留「报名方式及条件」认存量文档', async () => {
      const { service, aiService } = makeService();
      (aiService as any).chat = jest.fn().mockResolvedValue('参与方式：访问平台供应商门户注册并获取采购文件；资格条件：具有独立法人资格。');

      const out = await (service as any).aiExtractAnnouncementField('任意采购文件正文', 'registrationMethod');

      expect(out).toContain('参与方式');
      const [systemPrompt] = (aiService as any).chat.mock.calls[0];
      expect(systemPrompt).toContain('供应商资格条件及采购文件获取');
      // 旧栏目名保留——改词前发布的存量公告与采购文件仍按旧名提得出
      expect(systemPrompt).toContain('报名方式及条件');
      expect(systemPrompt).not.toContain('提取"报名方式及报名条件"（或供应商/投标人报名');
      // 平台没有「报名」这个动作：新正名下不再让人去「报名」，改述为「获取采购文件、参与采购的方式」
      expect(systemPrompt).toContain('获取采购文件、参与采购的方式');
      expect(systemPrompt).toContain('输出"无"');
    });

    it('scheduleRequirements：提示词不受本次改词影响', async () => {
      const { service, aiService } = makeService();
      (aiService as any).chat = jest.fn().mockResolvedValue('自合同签订之日起60日内完成供货。');

      await (service as any).aiExtractAnnouncementField('任意采购文件正文', 'scheduleRequirements');

      const [systemPrompt] = (aiService as any).chat.mock.calls[0];
      expect(systemPrompt).toContain('工期/供货期限/服务期限/交货期要求');
      expect(systemPrompt).not.toContain('报名');
    });
  });

  describe('改写面事实保全（2026-12-29 spec §3.3；2026-12-30 审查裁定：三处接规则 + 简报走数字自检）', () => {
    const warnOf = (service: unknown) =>
      jest.spyOn((service as unknown as { logger: { warn: jest.Mock } }).logger, 'warn').mockImplementation(() => undefined);
    const systemPromptOf = (aiService: { chat: jest.Mock }) => aiService.chat.mock.calls[0][0] as string;

    describe('润色端点 attachment-ai-polish', () => {
      it('systemPrompt 含事实保全规则段；模型改了数字，drift 把丢的与增的都报出来；不等长改写的 lengthRatio 是「改后／原文」', async () => {
        const { service, aiService } = makeService();
        const text = '本合同工期为60日历天，质保期为两年。';
        const polished = '本合同工期调整为90日历天，质保期延长至三十六个月，质保期内免费维修。';
        aiService.chat.mockResolvedValue(polished);

        const res = await service.aiPolishAttachmentSelection('pm-01', { text, instruction: '表述更正式一些' });

        expect(systemPromptOf(aiService)).toContain('保留原文全部数字');
        expect(res.polished).toBe(polished);
        expect(res.drift).toEqual({ lost: ['60'], added: ['90'] });
        // 改后比原文长：比值大于 1——实参写反（原文／改后）即小于 1
        expect(polished.length).toBeGreaterThan(text.length);
        expect(res.lengthRatio).toBeGreaterThan(1);
        expect(res.lengthRatio).toBeCloseTo(polished.length / text.length, 12);
      });

      it('AI 空输出回原文：drift 恒空、lengthRatio 为 1', async () => {
        const { service, aiService } = makeService();
        aiService.chat.mockResolvedValue('   ');

        const res = await service.aiPolishAttachmentSelection('pm-01', { text: '工期60天。', instruction: '润色' });

        expect(res).toEqual({ polished: '工期60天。', drift: { lost: [], added: [] }, lengthRatio: 1 });
      });

      it('AI 原样返回原文：同样零漂移', async () => {
        const { service, aiService } = makeService();
        aiService.chat.mockResolvedValue('工期60天。');

        const res = await service.aiPolishAttachmentSelection('pm-01', { text: '工期60天。', instruction: '润色' });

        expect(res.polished).toBe('工期60天。');
        expect(res.drift).toEqual({ lost: [], added: [] });
        expect(res.lengthRatio).toBe(1);
      });

      it('suggestion=true（要一条修改方向建议的那次调用）：systemPrompt 不带事实保全规则段——「不超过 30 字」与「输出长度与原文相当」相斥', async () => {
        const { service, aiService } = makeService();
        const text = '供应商应在合同签订后60日历天内完成供货，并提供24个月免费质保。';
        const suggestion = '建议补充质保起算时点与响应时限。';
        aiService.chat.mockResolvedValue(suggestion);

        const res = await service.aiPolishAttachmentSelection('pm-01', {
          text,
          instruction: '给出一个简洁的修改方向建议（不超过30字）。',
          suggestion: true,
        });

        expect(systemPromptOf(aiService)).toContain('招标/采购文件编写助手');
        expect(systemPromptOf(aiService)).not.toContain('保留原文全部数字');
        // 建议不是改写后的正文：drift 照算且 lost 必然非空——只对润色有意义，前端警示条只认润色那一次的响应
        expect(res.polished).toBe(suggestion);
        expect(res.drift).toEqual({ lost: ['60', '24'], added: [] });
        expect(res.lengthRatio).toBeCloseTo(suggestion.length / text.length, 12);
      });

      it.each([
        ['缺省', undefined],
        ['false', false],
        ['字符串 "true"（只认布尔真）', 'true'],
      ])('suggestion %s：按润色处理，规则段照常带上', async (_label, suggestion) => {
        const { service, aiService } = makeService();
        aiService.chat.mockResolvedValue('改写后的文本。');

        await service.aiPolishAttachmentSelection('pm-01', { text: '原文内容。', instruction: '润色', ...(suggestion === undefined ? {} : { suggestion: suggestion as boolean }) });

        expect(systemPromptOf(aiService)).toContain('保留原文全部数字');
      });
    });

    describe('aiMinimalPolish（概况抛光）', () => {
      const polish = (service: unknown, text: string) =>
        (service as unknown as { aiMinimalPolish: (t: string) => Promise<string> }).aiMinimalPolish(text);

      it('systemPrompt 含事实保全规则段', async () => {
        const { service, aiService } = makeService();
        aiService.chat.mockResolvedValue('校对后的概况文本，内容未变。');

        const out = await polish(service, '一段需要校对的概况文本，共二十个字符。');

        expect(systemPromptOf(aiService)).toContain('保留原文全部数字');
        expect(out).toBe('校对后的概况文本，内容未变。');
      });

      it('模型回的文本不足原文六成长度：不采用，返回原文（长度闸）', async () => {
        const { service, aiService } = makeService();
        const text = '甲'.repeat(20);
        const tooShort = '乙'.repeat(11); // 55%
        aiService.chat.mockResolvedValue(tooShort);

        expect(await polish(service, text)).toBe(text);
        expect(aiService.chat).toHaveBeenCalledTimes(1);
      });

      it('模型回的文本恰好六成长度：采用', async () => {
        const { service, aiService } = makeService();
        const exact = '乙'.repeat(12); // 60%
        aiService.chat.mockResolvedValue(exact);

        expect(await polish(service, '甲'.repeat(20))).toBe(exact);
      });
    });

    it('optimizeInitiationFields：调用 ai.service 时传事实保全规则段（extraRules）', async () => {
      const { service, prisma, aiService } = makeService();
      prisma.projectManagementItem.findUnique.mockResolvedValue({
        title: '示例项目',
        requesterName: '张三',
        requesterDepartment: '采购中心',
        procurementMethod: '询比采购',
        procurementCategory: '货物',
        budgetAmount: 120000,
        projectReason: '原事由',
        supplierRequirements: '原要求',
      });
      aiService.optimizeInitiationReasonAndRequirements.mockResolvedValue({
        projectReason: '优化后事由',
        supplierRequirements: '优化后要求',
      });

      const res = await service.optimizeInitiationFields('pm-01');

      expect(res).toEqual({ projectReason: '优化后事由', supplierRequirements: '优化后要求' });
      expect(aiService.optimizeInitiationReasonAndRequirements).toHaveBeenCalledWith(
        expect.objectContaining({ projectName: '示例项目' }),
        expect.stringContaining('保留原文全部数字'),
      );
    });

    /** 套桩 LLM 的真实 AiService——token 源与提示词是否同源，只有两边都走真的才测得出（桩的 factStrings 是自己说的） */
    const makeReal = () => {
      const llm = { chat: jest.fn(), chatJson: jest.fn() };
      const realAi = new AiService(undefined as never, undefined as never, llm as never, undefined as never, undefined as never, undefined as never);
      return { ...makeService({ aiService: realAi }), llm };
    };
    const PROJECT = { id: 'pm-01', projectCode: 'SW-TEST-001' };
    const run = (service: unknown, context: unknown) =>
      (service as unknown as { summaryWithFactCheck: (c: unknown, p: unknown) => Promise<string> }).summaryWithFactCheck(context, PROJECT);
    const IN_PROGRESS = {
      project: {
        title: '2026年度办公家具采购（第二批）',
        requesterName: '某甲',
        requesterDepartment: '采购中心',
        procurementMethod: '询比采购',
        procurementCategory: '货物',
        currentStage: 'PUBLIC_ANNOUNCEMENT',
        projectReason: '改善办公环境，首批120个工位',
        supplierRequirements: '按期交付，质保3年',
        budgetAmount: new Prisma.Decimal('1234000'),
      },
      fileAnalysisResults: [
        { stageKey: 'PUBLIC_ANNOUNCEMENT', fileName: '采购公告.pdf', contentSummary: '公示期5个工作日，3家供应商。' },
      ],
      isCompleted: false,
    };
    const ARCHIVED = {
      project: {
        ...IN_PROGRESS.project,
        currentStage: 'CONTRACT',
        awardedSupplier: '示例家具公司',
        contractAmount: new Prisma.Decimal('1234000.50'),
        budgetAmount: new Prisma.Decimal('1500000'),
        expertInfo: null,
        biddingUnits: null,
      },
      fileAnalysisResults: IN_PROGRESS.fileAnalysisResults,
      isCompleted: true,
    };

    describe('简报数字自检的 token 源：与提示词同一次装配（真实 AiService 套桩 LLM）', () => {
      it('在办简报：预算与标题年份提示词里没有，简报不带也不重试（此前在办项目只要有预算就必重试）', async () => {
        const { service, llm } = makeReal();
        llm.chat.mockResolvedValue('本项目为改善办公环境首批设置120个工位，质保3年，正推进至采购公告公示。');

        const out = await run(service, IN_PROGRESS);

        expect(out).toBe('本项目为改善办公环境首批设置120个工位，质保3年，正推进至采购公告公示。');
        expect(llm.chat).toHaveBeenCalledTimes(1);
        const userPrompt = llm.chat.mock.calls[0][1] as string;
        expect(userPrompt).toContain('首批120个工位');
        expect(userPrompt).not.toContain('归档信息');
        expect(userPrompt).not.toContain('1,234,000');
      });

      it('已归档简报丢了合同金额与预算 → 重调一次，清单里的数字都是模型这次看得到的；二轮补回后采用二轮', async () => {
        const { service, llm } = makeReal();
        const second = '本项目为改善办公环境首批设置120个工位，质保3年，合同金额1,234,000.5元（预算1,500,000元），已归档。';
        llm.chat
          .mockResolvedValueOnce('本项目为改善办公环境首批设置120个工位，质保3年，采购已完成归档。')
          .mockResolvedValueOnce(second);

        const out = await run(service, ARCHIVED);

        expect(out).toBe(second);
        expect(llm.chat).toHaveBeenCalledTimes(2);
        const [firstUser, secondUser] = [llm.chat.mock.calls[0][1] as string, llm.chat.mock.calls[1][1] as string];
        expect(firstUser).toContain('- 合同金额：1,234,000.5 元');
        expect(firstUser).toContain('- 预算金额：1,500,000 元');
        expect(firstUser).not.toContain('须保留');
        expect(secondUser).toContain('摘要须保留以下原文数字：1234000.5、1500000');
      });

      it('Decimal 形态的金额进 token 源：简报不带就重试，清单点名它（refreshProjectAnalysis 调用处传的正是 Decimal）', async () => {
        const { service, llm } = makeReal();
        llm.chat.mockResolvedValue('项目已完成采购并归档。');

        await run(service, { ...ARCHIVED, project: { ...ARCHIVED.project, projectReason: '改善办公环境', supplierRequirements: '按期交付' } });

        expect(llm.chat).toHaveBeenCalledTimes(2);
        expect(llm.chat.mock.calls[1][1]).toContain('摘要须保留以下原文数字：1234000.5、1500000');
      });

      it('相邻两行的数字不被千分位归并（token 源按行空格拼接，不用逗号）', async () => {
        const { service, llm } = makeReal();
        llm.chat.mockResolvedValue('项目将分批更换办公座椅，首批12把，要求345天内完成供货。');

        await run(service, {
          ...IN_PROGRESS,
          project: {
            ...IN_PROGRESS.project,
            projectReason: '分两批更换办公座椅，首批共计12',
            supplierRequirements: '345天内完成供货安装',
          },
        });

        // 逗号拼接会把「12」与「345」并成「12,345」→ 假 token 12345 → 误报丢失 → 调两次
        expect(llm.chat).toHaveBeenCalledTimes(1);
      });

      it('文件分析里的数字不进 token 源：简报不带公示期与家数也不重试', async () => {
        const { service, llm } = makeReal();
        llm.chat.mockResolvedValue('本项目为改善办公环境首批设置120个工位，质保3年，正推进至采购公告公示。');

        await run(service, IN_PROGRESS);

        expect(llm.chat).toHaveBeenCalledTimes(1);
      });

      it('文字预算项目（budgetAmount 落库为 0）：归档段渲染「暂缺」，简报不带 0 也不重试', async () => {
        const { service, llm } = makeReal();
        // 桩简报带着合同金额、不带 0：源里若有 0（渲染成「0 元」）就会重试
        llm.chat.mockResolvedValue('项目合同金额1,234,000.5元，已完成采购并归档。');

        const out = await run(service, {
          ...ARCHIVED,
          project: { ...ARCHIVED.project, projectReason: '改善办公环境', supplierRequirements: '按期交付', budgetAmount: new Prisma.Decimal('0') },
        });

        expect(llm.chat).toHaveBeenCalledTimes(1);
        expect(llm.chat.mock.calls[0][1]).toContain('- 预算金额：暂缺');
        expect(out).toBe('项目合同金额1,234,000.5元，已完成采购并归档。');
      });
    });

    describe('简报数字自检的采用规则：二轮确实更好才换', () => {
      const ok = (summary: string) => ({ summary, degraded: false, factStrings: ['合同金额 1,234,000 元', '工期 60 日'] });
      const fallback = (summary: string) => ({ summary, degraded: true, factStrings: ['合同金额 1,234,000 元', '工期 60 日'] });
      const NONE = '项目已完成归档。';
      const ALL = '合同金额1,234,000元，工期60日，项目已完成归档。';
      const AMOUNT_ONLY = '合同金额1,234,000元，项目已完成归档。';
      const DAYS_ONLY = '工期60日，项目已完成归档。';
      const context = { project: { title: '示例项目' }, fileAnalysisResults: [], isCompleted: true };

      it('二轮全部补回：用二轮，无告警', async () => {
        const { service, aiService } = makeService();
        const warn = warnOf(service);
        aiService.generateProjectSummary.mockResolvedValueOnce(ok(NONE)).mockResolvedValueOnce(ok(ALL));

        expect(await run(service, context)).toBe(ALL);
        expect(warn).not.toHaveBeenCalled();
      });

      it('二轮补回一部分：用二轮，告警带项目编号与仍缺的数字', async () => {
        const { service, aiService } = makeService();
        const warn = warnOf(service);
        aiService.generateProjectSummary.mockResolvedValueOnce(ok(NONE)).mockResolvedValueOnce(ok(AMOUNT_ONLY));

        expect(await run(service, context)).toBe(AMOUNT_ONLY);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('SW-TEST-001'));
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('60'));
        expect(warn.mock.calls[0][0]).not.toContain('1234000');
      });

      it('二轮一个没补回：用首轮并告警', async () => {
        const { service, aiService } = makeService();
        const warn = warnOf(service);
        aiService.generateProjectSummary.mockResolvedValueOnce(ok(NONE)).mockResolvedValueOnce(ok('项目已顺利完成归档。'));

        expect(await run(service, context)).toBe(NONE);
        expect(aiService.generateProjectSummary).toHaveBeenCalledTimes(2);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('SW-TEST-001'));
      });

      it('二轮丢了首轮没丢的数字：用首轮并告警', async () => {
        const { service, aiService } = makeService();
        const warn = warnOf(service);
        aiService.generateProjectSummary.mockResolvedValueOnce(ok(DAYS_ONLY)).mockResolvedValueOnce(ok(NONE));

        expect(await run(service, context)).toBe(DAYS_ONLY);
        expect(warn).toHaveBeenCalledTimes(1);
      });

      it('二轮补回一个又丢一个（数量相同、集合不同）：用首轮并告警', async () => {
        const { service, aiService } = makeService();
        const warn = warnOf(service);
        aiService.generateProjectSummary.mockResolvedValueOnce(ok(DAYS_ONLY)).mockResolvedValueOnce(ok(AMOUNT_ONLY));

        expect(await run(service, context)).toBe(DAYS_ONLY);
        expect(warn).toHaveBeenCalledTimes(1);
      });

      it('二轮缺的数量少了、但丢了首轮没丢的数字（不是收窄）：用首轮并告警', async () => {
        const { service, aiService } = makeService();
        const warn = warnOf(service);
        const four = (summary: string) => ({ summary, degraded: false, factStrings: ['甲 11 元', '乙 22 元', '丙 33 元', '丁 44 元'] });
        // 首轮只带了 44；二轮补回 22、33 却把 44 丢了——缺 3 个变缺 2 个，但 44 不在首轮的缺失清单里
        aiService.generateProjectSummary.mockResolvedValueOnce(four('丁44元。')).mockResolvedValueOnce(four('乙22元、丙33元。'));

        expect(await run(service, context)).toBe('丁44元。');
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('44'));
      });

      it('二轮调用抛错：用首轮并告警', async () => {
        const { service, aiService } = makeService();
        const warn = warnOf(service);
        aiService.generateProjectSummary.mockResolvedValueOnce(ok(AMOUNT_ONLY)).mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

        expect(await run(service, context)).toBe(AMOUNT_ONLY);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('SW-TEST-001'));
      });

      it('二轮回兜底文案：用首轮并告警——兜底句恰好带着全部数字也不顶首轮', async () => {
        const { service, aiService } = makeService();
        const warn = warnOf(service);
        aiService.generateProjectSummary.mockResolvedValueOnce(ok(NONE)).mockResolvedValueOnce(fallback(ALL));

        expect(await run(service, context)).toBe(NONE);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('SW-TEST-001'));
      });

      it('首轮就是兜底文案：不自检、不再调模型、原样返回', async () => {
        const { service, aiService } = makeService();
        const warn = warnOf(service);
        aiService.generateProjectSummary.mockResolvedValue(fallback('采购中心发起「示例项目」（询比采购），预算未知。项目已完成归档。'));

        expect(await run(service, context)).toBe('采购中心发起「示例项目」（询比采购），预算未知。项目已完成归档。');
        expect(aiService.generateProjectSummary).toHaveBeenCalledTimes(1);
        expect(warn).not.toHaveBeenCalled();
      });

      it('首轮数字齐全：只调一次、无告警', async () => {
        const { service, aiService } = makeService();
        const warn = warnOf(service);
        aiService.generateProjectSummary.mockResolvedValue(ok(ALL));

        expect(await run(service, context)).toBe(ALL);
        expect(aiService.generateProjectSummary).toHaveBeenCalledTimes(1);
        expect(warn).not.toHaveBeenCalled();
      });

      it('二轮的 context 只比首轮多一份自检清单，清单列出首轮丢的数字', async () => {
        const { service, aiService } = makeService();
        warnOf(service);
        aiService.generateProjectSummary.mockResolvedValueOnce(ok(DAYS_ONLY)).mockResolvedValueOnce(ok(ALL));

        await run(service, context);

        expect(aiService.generateProjectSummary.mock.calls[1][0]).toEqual({
          ...context,
          factCheckNote: '摘要须保留以下原文数字：1234000',
        });
      });
    });

    describe('两处调用点缓存的都是最终采用的那一份', () => {
      const attachment = {
        id: 'att-01',
        fileName: '采购公告.pdf',
        objectKey: 'project-management/file-01.pdf',
        mimeType: 'application/pdf',
        fileSize: 2048,
        createdAt: new Date('2026-05-11T10:00:00.000Z'),
      };
      const archivedProject = () => ({
        id: 'pm-01',
        projectCode: 'SW-TEST-001',
        title: '示例灌区量测水设施采购',
        requesterName: '某甲',
        requesterDepartment: '采购中心',
        procurementMethod: '询比采购',
        procurementCategory: '货物',
        currentStage: 'CONTRACT',
        status: 'ARCHIVED',
        projectReason: '为掌握示例灌区用水情况',
        supplierRequirements: '按期交付',
        awardedSupplier: '示例量测科技公司',
        contractAmount: new Prisma.Decimal('1234000.5'),
        budgetAmount: new Prisma.Decimal('1500000'),
        expertInfo: null,
        biddingUnits: null,
        stages: [
          {
            id: 'stage-ann',
            stageKey: 'PUBLIC_ANNOUNCEMENT',
            stageName: '采购公告公示',
            stageOrder: 4,
            status: 'COMPLETED',
            round: 1,
            attachments: [attachment],
          },
          { id: 'stage-contract', stageKey: 'CONTRACT', stageName: '合同', stageOrder: 8, status: 'COMPLETED', round: 1, attachments: [] },
        ],
      });
      const summaryWrites = (prisma: Record<string, any>) =>
        prisma.systemConfig.upsert.mock.calls.map(([arg]) => arg as { where: { key: string }; create: { value: string } }).filter((arg) => arg.where.key === 'pm-summary:pm-01');
      /** 真实的 generateProjectSummary（桩 LLM）+ 桩的文件分析——缓存落谁，要两半都是真的才测得出 */
      const realSummaryAi = (llm: { chat: jest.Mock; chatJson: jest.Mock }) => {
        const real = new AiService(undefined as never, undefined as never, llm as never, undefined as never, undefined as never, undefined as never);
        return {
          analyzeProjectDetail: jest.fn().mockResolvedValue({
            fileAnalyses: [{ objectKey: attachment.objectKey, fileName: attachment.fileName, stageMatch: '与采购公告公示步骤匹配。', contentSummary: '健康的文件摘要。' }],
          }),
          generateProjectSummary: real.generateProjectSummary.bind(real),
        };
      };
      const FIRST = '项目采购已完成并归档，流程规范。';
      const SECOND = '本项目合同金额1,234,000.5元，预算1,500,000元，已完成归档。';

      it('refreshProjectAnalysis：二轮回兜底文案 → 返回与缓存都是首轮简报', async () => {
        const llm = { chat: jest.fn(), chatJson: jest.fn() };
        const { service, prisma } = makeService({ aiService: realSummaryAi(llm) });
        prisma.projectManagementItem.findUnique.mockResolvedValue(archivedProject());
        llm.chat.mockResolvedValueOnce(FIRST).mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

        const res = (await service.refreshProjectAnalysis('pm-01')) as { summary: string };

        expect(res.summary).toBe(FIRST);
        expect(llm.chat).toHaveBeenCalledTimes(2);
        const writes = summaryWrites(prisma);
        expect(writes).toHaveLength(1);
        expect(writes[0].create.value).toBe(JSON.stringify({ summary: FIRST }));
        expect(JSON.stringify(prisma.systemConfig.upsert.mock.calls)).not.toContain('发起「');
      });

      it('refreshProjectAnalysis：二轮补回 → 缓存的是二轮', async () => {
        const llm = { chat: jest.fn(), chatJson: jest.fn() };
        const { service, prisma } = makeService({ aiService: realSummaryAi(llm) });
        prisma.projectManagementItem.findUnique.mockResolvedValue(archivedProject());
        llm.chat.mockResolvedValueOnce(FIRST).mockResolvedValueOnce(SECOND);

        const res = (await service.refreshProjectAnalysis('pm-01')) as { summary: string };

        expect(res.summary).toBe(SECOND);
        expect(summaryWrites(prisma).map((w) => w.create.value)).toEqual([JSON.stringify({ summary: SECOND })]);
      });

      it('analyzeProject：二轮回兜底文案 → 返回与缓存都是首轮简报', async () => {
        const llm = { chat: jest.fn(), chatJson: jest.fn() };
        const { service, prisma, readFileMock } = makeService({ aiService: realSummaryAi(llm) });
        prisma.projectManagementItem.findUnique.mockResolvedValue(archivedProject());
        readFileMock.mockRejectedValueOnce(Object.assign(new Error('enoent'), { code: 'ENOENT' })); // 简报旧文件缓存 miss
        llm.chat.mockResolvedValueOnce(FIRST).mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

        const res = await service.analyzeProject('pm-01', 'PUBLIC_ANNOUNCEMENT');

        expect(res.summary.contentSummary).toBe(FIRST);
        expect(llm.chat).toHaveBeenCalledTimes(2);
        const writes = summaryWrites(prisma);
        expect(writes).toHaveLength(1);
        expect(writes[0].create.value).toBe(JSON.stringify({ summary: FIRST }));
        expect(JSON.stringify(prisma.systemConfig.upsert.mock.calls)).not.toContain('发起「');
      });
    });

    it('三处接规则、简报走数字自检不接规则，规则段来自共用常量而非手抄（读源码守接线）', () => {
      const source = stripComments(readFileSync(resolve(__dirname, 'project-management.service.ts'), 'utf8'));
      // 规则段恰接三处：润色、概况抛光、立项优化（外加 import 那一处）
      expect((source.match(/\bFACT_PRESERVATION_RULE\b/g) ?? []).length).toBe(4);
      // 简报包装器不接规则（审查裁定 I-3：与 150–400 字压缩相斥），简报的事实闸是数字自检
      const wrapper = source.slice(source.indexOf('private async summaryWithFactCheck('), source.indexOf('async refreshProjectAnalysis('));
      expect(wrapper).not.toContain('FACT_PRESERVATION_RULE');
      expect(wrapper).not.toContain('extraRules');
      // generateProjectSummary 只允许出现在包装器内部（首轮 + 自检重试共两次）；两处调用点都走包装
      expect((source.match(/this\.aiService\.generateProjectSummary\(/g) ?? []).length).toBe(2);
      expect((source.match(/this\.summaryWithFactCheck\(/g) ?? []).length).toBe(2);
      // 规则段单源：服务源码里不出现规则正文
      expect(source).toContain("FACT_PRESERVATION_RULE } from './prompts/common.prompt'");
      expect(source.match(/保留原文全部数字/g) ?? []).toEqual([]);
    });
  });
});
