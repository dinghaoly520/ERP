import { Test, TestingModule } from '@nestjs/testing';
import { Logger } from '@nestjs/common';
import { SunshinePushService } from './sunshine-push.service';
import { Prisma } from '@prisma/client';
import { AnnouncementService } from './announcement.service';
import { AnnouncementAiService } from './announcement-ai.service';
import { PrismaService } from '../prisma/prisma.service';
import { sealField } from '../common/crypto/field-crypto';
import { minioClient } from '../upload/minio.client';
import { NOTIFICATION_REGISTRY_MAP } from '@water-erp/shared';

/** 建行加锁事务桩（2026-11-24）：带项目编号的建行走「锁项目行 → 查互斥 → 写入」同一事务。
 *  这里让事务客户端就是同一个桩，并按真实客户端形态补齐行锁要查的表（缺省查不到项目 = 无行可锁）。 */
const withLockTx = (prisma: any) => {
  prisma.$transaction ??= jest.fn(async (cb: any) => cb(prisma));
  prisma.$queryRaw ??= jest.fn().mockResolvedValue([]);
  prisma.projectManagementItem ??= { findUnique: jest.fn().mockResolvedValue(null) };
  prisma.bidProject ??= {};
  prisma.bidProject.findUnique ??= jest.fn().mockResolvedValue(null);
  return prisma;
};

// 解密门控断言依赖 KMS_SECRET（openField 拆封密封 bidPrice）。
const ANN_SPEC_KMS = 'test-kms-secret-from-announcement-spec';
const ANN_SPEC_ORIG_KMS = process.env.KMS_SECRET;
beforeAll(() => { process.env.KMS_SECRET = ANN_SPEC_KMS; });
afterAll(() => { if (ANN_SPEC_ORIG_KMS !== undefined) process.env.KMS_SECRET = ANN_SPEC_ORIG_KMS; else delete process.env.KMS_SECRET; });

describe('AnnouncementService — 多轮轮次收口（P1-2，2026-11-19 三门户审查）', () => {
  let service: AnnouncementService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      announcement: { findUnique: jest.fn(), delete: jest.fn(), count: jest.fn().mockResolvedValue(0), aggregate: jest.fn().mockResolvedValue({ _sum: { viewCount: 0 } }), findMany: jest.fn().mockResolvedValue([]) },
      bidProject: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
      bidDocument: { updateMany: jest.fn() },
      bidOpeningSession: { deleteMany: jest.fn() },
      bidOpeningRecord: { deleteMany: jest.fn() },
      bidScoreRecord: { deleteMany: jest.fn() },
      bidEvaluationResult: { deleteMany: jest.fn() },
      bidInvalidBid: { deleteMany: jest.fn() },
      notification: { deleteMany: jest.fn() },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    jest.spyOn(minioClient, 'removeObject').mockResolvedValue(undefined);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnnouncementService,
        { provide: PrismaService, useValue: prisma },
        { provide: AnnouncementAiService, useValue: {} },
        { provide: SunshinePushService, useValue: { onPublish: jest.fn() } },
      ],
    }).compile();
    service = module.get(AnnouncementService);
  });

  /** 二轮场景桩：PMI currentRound=2；当前轮行由 findFirst 供给；旧轮（ABORTED）放在
   *  findUnique 里当陷阱——裸查若被走到必命中它（旧行为即此病灶）。 */
  const setupRound2 = (round2Stage: string | null) => {
    prisma.projectManagementItem.findUnique.mockResolvedValue({ id: 'pmi-1', currentRound: 2 });
    prisma.bidProject.findFirst.mockResolvedValue(round2Stage ? { id: 'bp-r2', projectCode: 'SWHI-XB-1-R2', stage: round2Stage } : null);
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'bp-r1', projectCode: 'SWHI-XB-1', stage: 'ABORTED', riskNote: '' });
  };

  it('resolver：PMI 基础码 → 当前轮 findFirst 命中，编码直查不再被走（旧轮陷阱不命中）', async () => {
    setupRound2('SUBMIT');
    const bp = await (service as any).resolveLinkedBidProject('SWHI-XB-1', { id: true, projectCode: true, stage: true });
    expect(bp).toMatchObject({ id: 'bp-r2', stage: 'SUBMIT' });
    expect(prisma.bidProject.findUnique).not.toHaveBeenCalled();
  });

  it('resolver：非 PMI 编码（公告直建回写 BidProject 编码）→ 回退编码直查', async () => {
    prisma.projectManagementItem.findUnique.mockResolvedValue(null);
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'bp-direct', projectCode: 'BID-2026-1', stage: 'DOWNLOAD' });
    const bp = await (service as any).resolveLinkedBidProject('BID-2026-1', { id: true, stage: true });
    expect(bp).toMatchObject({ id: 'bp-direct' });
    expect(prisma.bidProject.findFirst).not.toHaveBeenCalled();
  });

  it('resolver：PMI 当前轮无项目行 → null（即便旧轮存在——直建分支将由发布联动补建当前轮）', async () => {
    setupRound2(null);
    const bp = await (service as any).resolveLinkedBidProject('SWHI-XB-1', { id: true, stage: true });
    expect(bp).toBeNull();
    expect(prisma.bidProject.findUnique).not.toHaveBeenCalled();
  });

  it('remove：二轮进行中（round-2 SUBMIT）→ 409 BID_IN_PROGRESS——旧轮 ABORTED 在库也不再放行（删除闸被架空修复）', async () => {
    setupRound2('SUBMIT');
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', title: 't', type: 'BID_NOTICE', status: 'PUBLISHED', relatedProjectCode: 'SWHI-XB-1' });
    prisma.bidProject.findUnique.mockClear(); // 陷阱在，但不应被走
    await expect(service.remove('a1')).rejects.toMatchObject({ response: { code: 'BID_IN_PROGRESS' } });
    expect(prisma.announcement.delete).not.toHaveBeenCalled();
    expect(prisma.bidProject.update).not.toHaveBeenCalled(); // 旧轮不再被贴「来源公告已删除」
  });

  it('补遗闸：二轮 DOWNLOAD → 放行（旧轮 ABORTED 在拦截集内，但当前轮才作数——第二轮补遗死端修复）', async () => {
    setupRound2('DOWNLOAD');
    await expect((service as any).assertAddendumProjectNotOpened('SWHI-XB-1')).resolves.toBeUndefined();
  });

  it('补遗闸：二轮已开标（OPENING）→ 400 ADDENDUM_BID_STARTED（当前轮活动仍拦）', async () => {
    setupRound2('OPENING');
    await expect((service as any).assertAddendumProjectNotOpened('SWHI-XB-1')).rejects.toMatchObject({ response: { code: 'ADDENDUM_BID_STARTED' } });
  });
});

describe('AnnouncementService — 待发布公告的采购文件列展示（2026-11-23 用户裁定）', () => {
  let service: AnnouncementService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      announcement: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnnouncementService,
        { provide: PrismaService, useValue: prisma },
        { provide: AnnouncementAiService, useValue: {} },
        { provide: SunshinePushService, useValue: { onPublish: jest.fn() } },
      ],
    }).compile();
    service = module.get(AnnouncementService);
  });

  it('草稿带 selectedTenderObjectKey 指针 → 合成 pending 采购文件标记（列表列显示；BidDocument 实体仍在发布时创建）', async () => {
    prisma.announcement.findMany.mockResolvedValue([
      {
        id: 'a1', title: '谈判文件公告', type: 'BID_NOTICE', status: 'DRAFT', bidDocument: null,
        metadata: { selectedTenderObjectKey: 'obj/key.pdf', selectedTenderFileName: '谈判文件.pdf' },
      },
    ]);
    const res = await service.list({ page: 1, pageSize: 10 });
    const item = res.items[0] as any;
    expect(item.bidDocument).toMatchObject({ title: '谈判文件.pdf', requirePayment: false });
    expect(item.bidDocumentPending).toBe(true);
  });

  it('已有真实 BidDocument 行 → 原样返回不加 pending 标记', async () => {
    prisma.announcement.findMany.mockResolvedValue([
      { id: 'a2', status: 'PUBLISHED', bidDocument: { id: 'bd1', title: '真实文档', requirePayment: true }, metadata: null },
    ]);
    const res = await service.list({ page: 1, pageSize: 10 });
    const item = res.items[0] as any;
    expect(item.bidDocument).toMatchObject({ id: 'bd1', requirePayment: true });
    expect(item.bidDocumentPending).toBeUndefined();
  });

  it('发布人列（2026-11-24 用户裁定）：includeAuthorName 批量联查 displayName、缺失回落 username、无 authorId 不附名', async () => {
    prisma.user = { findMany: jest.fn().mockResolvedValue([
      { id: 'u1', displayName: '张三', username: 'zhang-san' },
      { id: 'u2', displayName: null, username: 'Swhi-CGZX-05' },
    ]) };
    prisma.announcement.findMany.mockResolvedValue([
      { id: 'a1', status: 'PUBLISHED', bidDocument: null, metadata: null, authorId: 'u1' },
      { id: 'a2', status: 'PUBLISHED', bidDocument: null, metadata: null, authorId: 'u2' },
      { id: 'a3', status: 'PUBLISHED', bidDocument: null, metadata: null, authorId: null },
    ]);
    const res = await service.list({ page: 1, pageSize: 10 }, {}, { includeAuthorName: true });
    expect((res.items as any[]).map(i => i.authorName)).toEqual(['张三', 'Swhi-CGZX-05', undefined]);
    expect(prisma.user.findMany).toHaveBeenCalledTimes(1);
  });

  it('发布人列：默认（publicList/supplierList 共用路径）不联查不附名——内部员工姓名不出公开端', async () => {
    prisma.user = { findMany: jest.fn() };
    prisma.announcement.findMany.mockResolvedValue([
      { id: 'a1', status: 'PUBLISHED', bidDocument: null, metadata: null, authorId: 'u1' },
    ]);
    const res = await service.list({ page: 1, pageSize: 10 });
    expect((res.items[0] as any).authorName).toBeUndefined();
    expect(prisma.user.findMany).not.toHaveBeenCalled();
  });

  it('无指针草稿/无指针已发布 → 不合成', async () => {
    prisma.announcement.findMany.mockResolvedValue([
      { id: 'a3', status: 'DRAFT', bidDocument: null, metadata: null },
      { id: 'a4', status: 'PUBLISHED', bidDocument: null, metadata: {} },
    ]);
    const res = await service.list({ page: 1, pageSize: 10 });
    expect((res.items[0] as any).bidDocument).toBeNull();
    expect((res.items[1] as any).bidDocument).toBeNull();
  });
});

describe('AnnouncementService — P0-4 删除闸门（进行中项目禁删公告）', () => {
  let service: AnnouncementService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) }, // P1-2：轮次收口 resolver 先查 PMI（null→回退编码直查）
      announcement: { findUnique: jest.fn(), delete: jest.fn(), count: jest.fn().mockResolvedValue(0), aggregate: jest.fn().mockResolvedValue({ _sum: { viewCount: 0 } }), findMany: jest.fn().mockResolvedValue([]), update: jest.fn() },
      bidProject: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn(), update: jest.fn() },
      bidDocument: { updateMany: jest.fn() },
      bidOpeningSession: { deleteMany: jest.fn() },
      bidOpeningRecord: { deleteMany: jest.fn() },
      bidScoreRecord: { deleteMany: jest.fn() },
      bidEvaluationResult: { deleteMany: jest.fn() },
      bidInvalidBid: { deleteMany: jest.fn() },
      // 公告删除联动清通知（2026-11-04 堆积治理）：remove() 事务内删链接指向本公告的站内信
      notification: { deleteMany: jest.fn() },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    // 监听 MinIO 清理调用（若被触发将断言零调用；mock 掉真实实现避免误连 MinIO）
    jest.spyOn(minioClient, 'removeObject').mockResolvedValue(undefined);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnnouncementService,
        { provide: PrismaService, useValue: prisma },
        { provide: AnnouncementAiService, useValue: {} },
        { provide: SunshinePushService, useValue: { onPublish: jest.fn() } },
      ],
    }).compile();
    service = module.get(AnnouncementService);
  });

  it('I-2：删除变更公告 → 同事务清 supersededByAnnouncementId 反向链（防旧文件复活/下载死锁）', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ type: 'CHANGE_NOTICE', relatedProjectCode: null, status: 'PUBLISHED' });
    await service.remove('ann-change');
    expect(prisma.bidDocument.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { supersededByAnnouncementId: 'ann-change' },
        data: { supersededByAnnouncementId: null },
      }),
    );
  });


  describe('已发布口径收口（2026-10-28：live-only + OFFLINED 衍生态筛选）', () => {
    it('getStats.published 只数公示期内的 PUBLISHED（publicityEnd null 或未到期），公示期满单列 publicityEnded', async () => {
      prisma.announcement.count.mockImplementation(({ where }: any) =>
        where.OR ? Promise.resolve(8) : where.publicityEnd ? Promise.resolve(5) : Promise.resolve(13));
      const res = await service.getStats();
      expect(res.published).toBe(8);
      expect(res.publicityEnded).toBe(5);
      const publishedWhere = prisma.announcement.count.mock.calls
        .map((c: any[]) => c[0].where)
        .find((w: any) => Array.isArray(w.OR));
      expect(publishedWhere.status).toBe('PUBLISHED');
      expect(publishedWhere.OR).toEqual([
        { publicityEnd: null },
        { publicityEnd: { gt: expect.any(Date) } },
      ]);
    });

    it('list 支持 OFFLINED 衍生态：= PUBLISHED 且 publicityEnd 已过（与展示层「已下线」徽标同集）', async () => {
      await service.list({ status: 'OFFLINED', page: 1, pageSize: 10 });
      const where = prisma.announcement.findMany.mock.calls[0][0].where;
      expect(where.status).toBe('PUBLISHED');
      expect(where.publicityEnd).toEqual({ lte: expect.any(Date) });
    });

    it('companyCounts 同款 OFFLINED 翻译（admin 分组计数与列表同集，不归零）', async () => {
      prisma.announcement.groupBy = jest.fn().mockResolvedValue([]);
      await service.companyCounts({ status: 'OFFLINED' });
      const where = prisma.announcement.groupBy.mock.calls[0][0].where;
      expect(where.status).toBe('PUBLISHED');
      expect(where.publicityEnd).toEqual({ lte: expect.any(Date) });
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const inFlightStages = ['SUBMIT', 'OPENING', 'EVALUATING'] as const;
  for (const stage of inFlightStages) {
    it(`${stage} 项目删公告 → 409 BID_IN_PROGRESS 且零销毁副作用`, async () => {
      prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', relatedProjectCode: 'X', type: 'BID_NOTICE', status: 'PUBLISHED' });
      prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'X', stage, riskNote: '' });

      await expect(service.remove('a1')).rejects.toMatchObject({ response: { code: 'BID_IN_PROGRESS' } });
      // 零副作用：五个 deleteMany / removeObject / announcement.delete 均未调
      for (const key of ['bidOpeningSession', 'bidOpeningRecord', 'bidScoreRecord', 'bidEvaluationResult', 'bidInvalidBid']) {
        expect(prisma[key].deleteMany).not.toHaveBeenCalled();
      }
      expect(minioClient.removeObject).not.toHaveBeenCalled();
      expect(prisma.announcement.delete).not.toHaveBeenCalled();
    });
  }

  it('DOWNLOAD 项目删公告 → 可删且仅解关联（终审裁定，不级联）', async () => {
    // 终审裁定（2026-08-21）：DOWNLOAD 不再走级联复位路径——仅追加风险备注 + 解绑标书，公告照常删除。
    prisma.announcement.findUnique.mockResolvedValue({ type: 'BID_NOTICE', relatedProjectCode: 'C1', status: 'PUBLISHED' });
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'C1', stage: 'DOWNLOAD', riskNote: '' });
    prisma.bidProject.update.mockResolvedValue({});
    prisma.bidDocument.updateMany.mockResolvedValue({});
    prisma.announcement.delete.mockResolvedValue({});

    await expect(service.remove('ann1')).resolves.toMatchObject({ deleted: true });

    expect(prisma.bidProject.update).toHaveBeenCalled();
    expect(prisma.bidOpeningSession.deleteMany).not.toHaveBeenCalled();
    expect(prisma.announcement.delete).toHaveBeenCalled();
  });

  it('ARCHIVED 项目删公告 → 可删且不级联（回归）', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ type: 'BID_NOTICE', relatedProjectCode: 'C1', status: 'PUBLISHED' });
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'C1', stage: 'ARCHIVED', riskNote: '' });
    prisma.bidProject.update.mockResolvedValue({});
    prisma.bidDocument.updateMany.mockResolvedValue({});
    prisma.announcement.delete.mockResolvedValue({});

    await expect(service.remove('ann1')).resolves.toMatchObject({ deleted: true });

    expect(prisma.announcement.delete).toHaveBeenCalled();
    for (const key of ['bidOpeningSession', 'bidOpeningRecord', 'bidScoreRecord', 'bidEvaluationResult', 'bidInvalidBid']) {
      expect(prisma[key].deleteMany).not.toHaveBeenCalled();
    }
  });

  it('ABORTED（流标）项目删公告 → 可删且仅解关联、stage 不变（终审裁定）', async () => {
    // 终审裁定（2026-08-21）：ABORTED 视为 ARCHIVED 同类终态——仅解关联，不级联、不重置。
    prisma.announcement.findUnique.mockResolvedValue({ type: 'BID_NOTICE', relatedProjectCode: 'C1', status: 'PUBLISHED' });
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'C1', stage: 'ABORTED', riskNote: '' });
    prisma.bidProject.update.mockResolvedValue({});
    prisma.bidDocument.updateMany.mockResolvedValue({});
    prisma.announcement.delete.mockResolvedValue({});

    await expect(service.remove('ann1')).resolves.toMatchObject({ deleted: true });

    expect(prisma.announcement.delete).toHaveBeenCalled();
    // 零级联销毁：五个 deleteMany 与 MinIO 清理均不触发
    for (const key of ['bidOpeningSession', 'bidOpeningRecord', 'bidScoreRecord', 'bidEvaluationResult', 'bidInvalidBid']) {
      expect(prisma[key].deleteMany).not.toHaveBeenCalled();
    }
    expect(minioClient.removeObject).not.toHaveBeenCalled();
    // stage 不重置（data 不含 stage 字段）、风险备注照常追加、标书解关联照常执行
    expect(prisma.bidProject.update.mock.calls[0][0].data).not.toHaveProperty('stage');
    expect(prisma.bidProject.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { projectCode: 'C1' },
        data: expect.objectContaining({ riskNote: '（来源公告已删除）' }),
      }),
    );
    expect(prisma.bidDocument.updateMany).toHaveBeenCalledWith({ where: { announcementId: 'ann1' }, data: { bidProjectId: null } });
  });

  it('无关联项目删公告 → 可删', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', relatedProjectCode: null, type: 'BID_NOTICE', status: 'PUBLISHED' });
    prisma.announcement.delete.mockResolvedValue({});

    await expect(service.remove('a1')).resolves.toMatchObject({ deleted: true });

    expect(prisma.bidProject.findUnique).not.toHaveBeenCalled();
    expect(prisma.announcement.delete).toHaveBeenCalled();
  });
});

describe('AnnouncementService — getParticipants 标题兜底公司闸（2026-11-13）', () => {
  let service: AnnouncementService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      announcement: { findUnique: jest.fn() },
      bidProject: { findUnique: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) },
      procurementProject: { findUnique: jest.fn().mockResolvedValue(null) },
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn() },
      bidSupplier: { findMany: jest.fn().mockResolvedValue([]) },
      supplierBidSubmission: { findMany: jest.fn().mockResolvedValue([]) },
      supplierBidIntent: { findMany: jest.fn().mockResolvedValue([]) },
      bidDocument: { findUnique: jest.fn().mockResolvedValue(null) },
      bidDocumentAccess: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnnouncementService,
        { provide: PrismaService, useValue: prisma },
        { provide: AnnouncementAiService, useValue: {} },
        { provide: SunshinePushService, useValue: { onPublish: jest.fn() } },
      ],
    }).compile();
    service = module.get(AnnouncementService);
  });

  it('PMI 外键 miss 的标题兜底必须带公司约束——他司同名项目不得串入', async () => {
    // 实录风险面：同名项目家族 ×N（如「便携式全液压岩心钻机」×8），兜底若全局按标题
    // 匹配，A 公司公告可命中 B 公司同名项目的名册（2026-09-29 修过主链、兜底仍裸奔）
    prisma.announcement.findUnique.mockResolvedValue({
      id: 'ann1', type: 'BID_NOTICE', title: '某公告', relatedProjectCode: 'C1', companyId: 'co-A',
    });
    prisma.bidProject.findUnique.mockResolvedValue(null); // 编码直找 miss
    prisma.projectManagementItem.findFirst.mockResolvedValue({
      id: 'pmi1', title: '同名项目', projectCode: 'C1', currentStage: '', bidOpeningTime: null,
    });
    prisma.bidProject.findFirst
      .mockResolvedValueOnce(null) // PMI 外键关联 miss（每项目两跳：FK→标题）
      .mockResolvedValueOnce(null); // 标题兜底也 miss（他司同名不该命中）

    const r = await service.getParticipants('ann1');
    const titleCall = prisma.bidProject.findFirst.mock.calls.find(
      (c: any[]) => c[0]?.where?.name === '同名项目',
    );
    expect(titleCall).toBeTruthy();
    expect(titleCall![0].where.companyId).toBe('co-A'); // 公司闸是断言核心
    expect(r.project?.name).toBe('同名项目'); // 未命中时回 PMI 伪项目，不串他司名册
    expect(r.suppliers).toEqual([]);
  });

  it('平台级公告（companyId null）兜底只配无归属项目', async () => {
    prisma.announcement.findUnique.mockResolvedValue({
      id: 'ann2', type: 'BID_NOTICE', title: '某公告', relatedProjectCode: 'C2', companyId: null,
    });
    prisma.bidProject.findUnique.mockResolvedValue(null);
    prisma.projectManagementItem.findFirst.mockResolvedValue({
      id: 'pmi2', title: '同名项目B', projectCode: 'C2', currentStage: '', bidOpeningTime: null,
    });
    await service.getParticipants('ann2');
    const titleCall = prisma.bidProject.findFirst.mock.calls.find(
      (c: any[]) => c[0]?.where?.name === '同名项目B',
    );
    expect(titleCall![0].where.companyId).toBeNull(); // null↔null：平台级只配平台级
  });
});

describe('AnnouncementService — getParticipants 报价解密门控', () => {
  let service: AnnouncementService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) }, // P1-2：轮次收口 resolver 先查 PMI（null→回退编码直查）
      announcement: { findUnique: jest.fn() },
      bidProject: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn() },
      bidSupplier: { findMany: jest.fn() },
      supplierBidSubmission: { findMany: jest.fn() },
      supplierBidIntent: { findMany: jest.fn().mockResolvedValue([]) },
      bidDocument: { findUnique: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
      bidDocumentAccess: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnnouncementService,
        { provide: PrismaService, useValue: prisma },
        { provide: AnnouncementAiService, useValue: {} },
        { provide: SunshinePushService, useValue: { onPublish: jest.fn() } },
      ],
    }).compile();
    service = module.get(AnnouncementService);
  });

  it('未解密供应商 → 行不含 bidPrice（封存报价泄密修复：该字段已整体移出本端点）', async () => {
    // 现行口径：getParticipants 的 SupplierRow 不含 bidPrice——无论阶段/解密态一律不暴露报价。
    prisma.announcement.findUnique.mockResolvedValue({ type: 'BID_NOTICE', relatedProjectCode: 'C1' });
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'C1', stage: 'OPENING', deadline: new Date() });
    prisma.bidSupplier.findMany.mockResolvedValue([
      { supplierId: 'su1', supplierName: '甲公司', decryptStatus: 'PENDING', submitStatus: '已提交', supplier: { classification: { name: 'A' } } },
    ]);
    const sealed = sealField('980000', ANN_SPEC_KMS);
    prisma.supplierBidSubmission.findMany.mockResolvedValue([
      { supplierId: 'su1', status: 'submitted', submittedAt: new Date(), bidPrice: sealed },
    ]);

    const result = await service.getParticipants('ann1');
    expect(result.suppliers[0]).not.toHaveProperty('bidPrice');
    expect(result.suppliers[0].submitted).toBe(true);
    expect(result.suppliers[0].submittedAt).not.toBeNull();
  });

  it('已解密（SUCCESS）供应商 → 行同样不含 bidPrice', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ type: 'BID_NOTICE', relatedProjectCode: 'C1' });
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'C1', stage: 'OPENING', deadline: new Date() });
    prisma.bidSupplier.findMany.mockResolvedValue([
      { supplierId: 'su1', supplierName: '甲公司', decryptStatus: 'SUCCESS', submitStatus: '已提交', supplier: { classification: { name: 'A' } } },
    ]);
    const sealed = sealField('1234567', ANN_SPEC_KMS);
    prisma.supplierBidSubmission.findMany.mockResolvedValue([
      { supplierId: 'su1', status: 'submitted', submittedAt: new Date(), bidPrice: sealed },
    ]);

    const result = await service.getParticipants('ann1');
    expect(result.suppliers[0]).not.toHaveProperty('bidPrice');
  });

  it('旧明文 bidPrice（无 v1: 前缀）也不应经 legacy 路径回归暴露', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ type: 'BID_NOTICE', relatedProjectCode: 'C1' });
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'C1', stage: 'EVALUATING', deadline: new Date() });
    prisma.bidSupplier.findMany.mockResolvedValue([
      { supplierId: 'su1', supplierName: '甲公司', decryptStatus: 'SUCCESS', submitStatus: '已提交', supplier: { classification: { name: 'A' } } },
    ]);
    prisma.supplierBidSubmission.findMany.mockResolvedValue([
      { supplierId: 'su1', status: 'submitted', submittedAt: new Date(), bidPrice: '770000' }, // legacy 明文
    ]);

    const result = await service.getParticipants('ann1');
    expect(result.suppliers[0]).not.toHaveProperty('bidPrice');
  });
});

describe('AnnouncementService — syncBidProject 公告直建补 PMI (N16-A)', () => {
  const makeSvc = async (bidService: any, projectManagementService: any, prismaOverrides: Record<string, any> = {}) => {
    const prisma: any = {
      bidProject: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue({}) },
      announcement: { update: jest.fn().mockResolvedValue({}) },
      // 重新发布重置（2026-12-02）：既有项目分支必经 resetSupplierRoundStateOnRepublish——
      // findFirst 默认 null（无其他采购公告文档、不触发重置）；意向/名册 mock 供断言不炸
      bidDocument: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
      supplierBidIntent: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      bidSupplier: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      // P1 编码空间次序：syncBidProject 先按 PMI 编码 findUnique（BID-1 非 PMI → null 回退
      // BidProject 直查）——此前缺此 mock 靠 syncBidProject 吞错静默绿（2026-10-30 吞错
      // 移除后暴露）
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
      ...prismaOverrides,
    };
    const { AnnouncementService: Svc } = await import('./announcement.service');
    const service: any = new (Svc as any)(prisma, {}, bidService, projectManagementService);
    return { service, prisma };
  };

  const ann = {
    id: 'ann1', title: '公告直建项目X', publishDate: new Date('2026-08-17T08:00:00Z'),
    authorId: 'author-1', relatedProjectCode: null,
    metadata: { method: '竞价采购', budget: 900000, openTime: '2026-08-20T10:00:00', deadline: '2026-08-25T17:00:00' },
  };

  it('无既有项目 → 建 BidProject 同时补建 PMI 并回填关联', async () => {
    const createFromAnnouncement = jest.fn().mockResolvedValue({ id: 'p1', projectCode: 'BID-1787000001', riskNote: '（来自公告自动创建）' });
    const createItemFromAnnouncement = jest.fn().mockResolvedValue({ id: 'pm-1', projectCode: 'JJ-2026081701' });
    const { service, prisma } = await makeSvc({ createFromAnnouncement }, { createItemFromAnnouncement });

    await service.syncBidProject('ann1', { ...ann });

    expect(createItemFromAnnouncement).toHaveBeenCalledTimes(1);
    expect(createItemFromAnnouncement).toHaveBeenCalledWith(
      { companyId: undefined, companyName: undefined }, // 公司归属跟随公告（2026-08-20）
      prisma,
      expect.objectContaining({ title: '公告直建项目X', procurementMethod: '竞价采购', budget: 900000, authorId: 'author-1' }),
    );
    expect(prisma.bidProject.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'p1' },
        data: expect.objectContaining({ projectManagementItemId: 'pm-1' }),
      }),
    );
    expect(prisma.announcement.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { relatedProjectCode: 'BID-1787000001' } }),
    );
  });

  it('已有既有项目（幂等分支）→ 不再补建 PMI', async () => {
    const createItemFromAnnouncement = jest.fn();
    // syncFromAnnouncement mock 必给（既有项目分支必经；此前缺 mock 靠 syncBidProject
    // 吞错静默绿，2026-10-30 吞错移除后暴露）
    const { service } = await makeSvc({ syncFromAnnouncement: jest.fn().mockResolvedValue({}) }, { createItemFromAnnouncement }, {
      bidProject: { findUnique: jest.fn().mockResolvedValue({ id: 'p-existing', projectCode: 'BID-1' }), update: jest.fn() },
    });

    await service.syncBidProject('ann1', { ...ann, relatedProjectCode: 'BID-1' });

    expect(createItemFromAnnouncement).not.toHaveBeenCalled();
  });
});

describe('AnnouncementService — syncBidProject 重新发布重置供应商参与状态（2026-12-02）', () => {
  // 场景：采购公告隐藏/下架后，对同一项目再发新采购公告——拟参与意向（SupplierBidIntent）
  // 与名册下载状态（BidSupplier.downloadStatus/lastDownloadAt）须重置，否则供应商门户
  // 「已确认参与」恒锁死、公告「投标情况」显示旧下载时间
  const ann = {
    id: 'ann-new', title: '重新发布的采购公告', publishDate: new Date('2026-12-02T08:00:00Z'),
    authorId: 'author-1', relatedProjectCode: 'BID-1',
    metadata: { method: '公开招标', openTime: '2026-12-10T10:00:00', deadline: '2026-12-15T17:00:00' },
  };

  const makeSvc = async (prismaOverrides: Record<string, any> = {}) => {
    const prisma: any = {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) }, // BID-1 非 PMI → 回退编码直查命中既有项目
      bidProject: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue({ id: 'p-existing', projectCode: 'BID-1' }), update: jest.fn() },
      announcement: { update: jest.fn().mockResolvedValue({}) },
      bidDocument: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
      supplierBidIntent: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      bidSupplier: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
      ...prismaOverrides,
    };
    const { AnnouncementService: Svc } = await import('./announcement.service');
    const service: any = new (Svc as any)(prisma, {}, { syncFromAnnouncement: jest.fn().mockResolvedValue({}) }, undefined);
    return { service, prisma };
  };

  it('项目还挂有其他采购公告的招标文件 → 清除拟参与意向、名册下载状态回待下载', async () => {
    const { service, prisma } = await makeSvc({
      bidDocument: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue({ id: 'doc-old' }) },
      supplierBidIntent: { deleteMany: jest.fn().mockResolvedValue({ count: 2 }) },
      bidSupplier: { updateMany: jest.fn().mockResolvedValue({ count: 3 }) },
    });

    await service.syncBidProject('ann-new', { ...ann });

    // 判据：排除本次公告、仅认采购公告（补遗/变更是修正而非重新发布，不触发）
    expect(prisma.bidDocument.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        bidProjectId: 'p-existing',
        announcementId: { not: 'ann-new' },
        announcement: { type: 'BID_NOTICE' },
      },
    }));
    expect(prisma.supplierBidIntent.deleteMany).toHaveBeenCalledWith({ where: { projectId: 'p-existing' } });
    expect(prisma.bidSupplier.updateMany).toHaveBeenCalledWith({
      where: { projectId: 'p-existing' },
      data: { downloadStatus: '待下载', lastDownloadAt: null },
    });
  });

  it('项目无其他采购公告文档（首次对既有项目发布）→ 不重置', async () => {
    const { service, prisma } = await makeSvc();

    await service.syncBidProject('ann-new', { ...ann });

    expect(prisma.supplierBidIntent.deleteMany).not.toHaveBeenCalled();
    expect(prisma.bidSupplier.updateMany).not.toHaveBeenCalled();
  });

  it('重置失败 → 随发布联动上抛（发布路径 catch 落 projectSyncWarning，不静默吞）', async () => {
    const { service } = await makeSvc({
      bidDocument: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue({ id: 'doc-old' }) },
      supplierBidIntent: { deleteMany: jest.fn().mockRejectedValue(new Error('db down')) },
    });

    await expect(service.syncBidProject('ann-new', { ...ann })).rejects.toThrow('db down');
  });
});

describe('AnnouncementService — A-87 发布钩子（招标要点提取前移）', () => {
  const ann = {
    id: 'ann1', title: 'T', publishDate: new Date(), authorId: 'u1', relatedProjectCode: null,
    metadata: { method: '公开招标', openTime: '2026-09-10T10:00:00', deadline: '2026-09-15T17:00:00' },
  };

  const makeSvc = async (bidService: any, prismaOverrides: Record<string, any> = {}) => {
    const prisma: any = {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) }, // P1-2：轮次收口 resolver 先查 PMI（null→回退编码直查）
      bidProject: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue({}) },
      announcement: { update: jest.fn().mockResolvedValue({}) },
      // 重新发布重置（2026-12-02）：既有项目分支必经 resetSupplierRoundStateOnRepublish（默认不触发）
      bidDocument: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
      supplierBidIntent: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      bidSupplier: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
      ...prismaOverrides,
    };
    const { AnnouncementService: Svc } = await import('./announcement.service');
    // projectManagementService 传 undefined——PMI 补建分支跳过，聚焦发布钩子本身
    const service: any = new (Svc as any)(prisma, {}, bidService, undefined);
    return { service, prisma };
  };

  it('直建新项目成功 → 触发 ensureTenderAnalysis(新项目 id)', async () => {
    const ensureTenderAnalysis = jest.fn().mockResolvedValue(true);
    const { service } = await makeSvc({
      createFromAnnouncement: jest.fn().mockResolvedValue({ id: 'p-new', projectCode: 'BID-1' }),
      ensureTenderAnalysis,
    });
    await service.syncBidProject('ann1', { ...ann });
    expect(ensureTenderAnalysis).toHaveBeenCalledTimes(1);
    expect(ensureTenderAnalysis).toHaveBeenCalledWith('p-new');
  });

  it('关联既有项目 → 触发 ensureTenderAnalysis(既有项目 id)', async () => {
    const ensureTenderAnalysis = jest.fn().mockResolvedValue(true);
    const { service } = await makeSvc(
      { syncFromAnnouncement: jest.fn().mockResolvedValue({}), ensureTenderAnalysis },
      {
        // P1 编码空间次序：先按 PMI 编码查（此处 BID-1 非 PMI → null 回退 BidProject 直查）
        projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
        bidProject: { findUnique: jest.fn().mockResolvedValue({ id: 'p-existing', projectCode: 'BID-1' }), findFirst: jest.fn().mockResolvedValue(null), update: jest.fn() },
      },
    );
    await service.syncBidProject('ann1', { ...ann, relatedProjectCode: 'BID-1' });
    expect(ensureTenderAnalysis).toHaveBeenCalledWith('p-existing');
  });

  it('提取入队失败 → 仅告警不阻塞发布（syncBidProject 正常返回，无未处理拒绝）', async () => {
    const ensureTenderAnalysis = jest.fn().mockRejectedValue(new Error('Redis down'));
    const { service } = await makeSvc({
      createFromAnnouncement: jest.fn().mockResolvedValue({ id: 'p2', projectCode: 'BID-2' }),
      ensureTenderAnalysis,
    });
    await expect(service.syncBidProject('ann1', { ...ann })).resolves.toBeUndefined();
    await new Promise(r => setImmediate(r)); // flush 微任务：rejection 须已被 .catch 吞掉
  });

  it('流标公告（metadata.category=failed_bid，读原始 metadata）→ 不触发提取', async () => {
    const ensureTenderAnalysis = jest.fn();
    const { service } = await makeSvc(
      { syncFromAnnouncement: jest.fn().mockResolvedValue({}), abortBidProject: jest.fn().mockResolvedValue({}), ensureTenderAnalysis },
      {
        projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
        bidProject: { findUnique: jest.fn().mockResolvedValue({ id: 'p-abort', projectCode: 'BID-3' }), findFirst: jest.fn().mockResolvedValue(null), update: jest.fn() },
      },
    );
    await service.syncBidProject('ann1', {
      ...ann, relatedProjectCode: 'BID-3',
      metadata: { ...ann.metadata, category: 'failed_bid' },
    });
    await new Promise(r => setImmediate(r));
    expect(ensureTenderAnalysis).not.toHaveBeenCalled();
  });
});

describe('AnnouncementService — E2 category 白名单（failed_bid 死分支复活）', () => {
  const ann = {
    id: 'ann1', title: 'T', publishDate: new Date(), authorId: 'u1', relatedProjectCode: 'BID-E2',
    metadata: { method: '公开招标', openTime: '2026-09-10T10:00:00', deadline: '2026-09-15T17:00:00' },
  };

  const makeSvc = async (bidService: any, prismaOverrides: Record<string, any> = {}) => {
    const prisma: any = {
      bidProject: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue({ id: 'p-e2', projectCode: 'BID-E2' }), update: jest.fn() },
      announcement: { update: jest.fn().mockResolvedValue({}) },
      // 重新发布重置（2026-12-02）：既有项目分支必经 resetSupplierRoundStateOnRepublish（默认不触发）
      bidDocument: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
      supplierBidIntent: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      bidSupplier: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      // P1 编码空间次序（2026-09-07）：syncBidProject 先按 PMI 编码 findUnique——缺此 mock 即 TypeError
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
      ...prismaOverrides,
    };
    const { AnnouncementService: Svc } = await import('./announcement.service');
    const service: any = new (Svc as any)(prisma, {}, bidService, undefined);
    return { service, prisma };
  };

  it('流标公告（category=failed_bid）→ :650 分支经 meta.category 可达：关联项目置 ABORTED', async () => {
    const abortBidProject = jest.fn().mockResolvedValue({});
    const { service } = await makeSvc({
      syncFromAnnouncement: jest.fn().mockResolvedValue({}),
      abortBidProject,
      ensureTenderAnalysis: jest.fn(),
    });
    await service.syncBidProject('ann1', {
      ...ann, metadata: { ...ann.metadata, category: 'failed_bid' },
    });
    // 白名单化前 validateMetadata 剥落 category，meta.category 恒 undefined（死分支）——此断言红即复现
    //（2026-10-30 起 actorId=公告作者随联动传入，流标留痕有操作人）
    expect(abortBidProject).toHaveBeenCalledWith('p-e2', 'u1');
  });

  it('流标公告发布：项目已 ARCHIVED（开标归档流标）→ 跳过联动流标不抛错（2026-10-23 统一流）', async () => {
    const abortBidProject = jest.fn().mockResolvedValue({});
    const { service } = await makeSvc(
      { syncFromAnnouncement: jest.fn().mockResolvedValue({}), abortBidProject, ensureTenderAnalysis: jest.fn() },
      {
        bidProject: {
          // 第一次：P1 编码空间匹配查询；第二次：联动前终态复查（select stage）
          findUnique: jest.fn()
            .mockResolvedValueOnce({ id: 'p-e2', projectCode: 'BID-E2' })
            .mockResolvedValueOnce({ stage: 'ARCHIVED' }),
          update: jest.fn(),
        },
      },
    );
    await expect(service.syncBidProject('ann1', {
      ...ann, metadata: { ...ann.metadata, category: 'failed_bid' },
    })).resolves.toBeUndefined();
    expect(abortBidProject).not.toHaveBeenCalled();
  });

  it('非法枚举值（category=hacker）→ validateMetadata 剥落，不走流标分支', async () => {
    // validateMetadata 为 private static，经构造器直接断言剥落语义
    const { AnnouncementService: Svc } = await import('./announcement.service');
    const meta = (Svc as any).validateMetadata({ ...ann.metadata, category: 'hacker' });
    expect(meta.category).toBeUndefined();
    expect(meta.method).toBe('公开招标'); // 其余白名单键不受影响

    const abortBidProject = jest.fn().mockResolvedValue({});
    const { service } = await makeSvc({
      syncFromAnnouncement: jest.fn().mockResolvedValue({}),
      abortBidProject,
      ensureTenderAnalysis: jest.fn(),
    });
    await service.syncBidProject('ann1', {
      ...ann, metadata: { ...ann.metadata, category: 'hacker' },
    });
    await new Promise(r => setImmediate(r));
    expect(abortBidProject).not.toHaveBeenCalled();
  });

  it('预算文字形态（2026-12-03）：文字预算原样保留、纯数字串归一为 number、空串剥落', async () => {
    // validateMetadata 为 private static，经构造器直接断言剥落语义（同上用例口径）
    const { AnnouncementService: Svc } = await import('./announcement.service');
    const validate = (raw: any) => (Svc as any).validateMetadata(raw);
    // 文字原样保留——此前 type:'number' 对文字 Number() 得 NaN、JSON 落库即 null，公告预算项无声消失
    expect(validate({ method: '公开招标', budget: '详见采购文件' }).budget).toBe('详见采购文件');
    expect(validate({ budget: '约120万元' }).budget).toBe('约120万元');
    // 纯数字串/数值照旧归一
    expect(validate({ budget: '1200000' }).budget).toBe(1200000);
    expect(validate({ budget: '1200000.50' }).budget).toBe(1200000.5);
    expect(validate({ budget: 900000 }).budget).toBe(900000);
    // 空白串剥落（防 Number('')=0 凭空造 0 元预算）
    expect(validate({ budget: '   ' }).budget).toBeUndefined();
  });
});


describe('backlog A — 公告直建失败 projectSyncWarning（发布不阻塞）', () => {
  let svc: any;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) }, // P1-2：轮次收口 resolver 先查 PMI（null→回退编码直查）
      announcement: { create: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
    };
    const { AnnouncementService } = await import('./announcement.service');
    svc = Object.create(AnnouncementService.prototype);
    svc.prisma = prisma;
    withLockTx(prisma); // 建行加锁事务（2026-11-24）
    svc.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
    svc.announcementAi = { summarize: jest.fn().mockResolvedValue('AI 摘要') };
    svc.notificationService = undefined;
    // syncBidProject 抛错——模拟 24h 校验失败等联动错误
    svc.syncBidProject = jest.fn().mockRejectedValue(new Error('截标须为开标前 10 分钟'));
  });

  it('联动失败 → 公告仍创建成功，响应带 projectSyncWarning', async () => {
    const created = {
      id: 'a1', title: 'T', type: 'BID_NOTICE', status: 'PUBLISHED', content: 'c',
      publishDate: new Date(), metadata: { method: '公开招标', openTime: '2099-01-01T00:00:00Z', deadline: '2098-12-30T00:00:00Z' },
      relatedProjectCode: null, authorId: 'u1', companyId: null, companyName: null,
    };
    prisma.announcement.create.mockResolvedValue(created);
    // create 对 BID_NOTICE 发布返回 this.get(result.id)——findUnique 回同一对象（携带 warning）
    prisma.announcement.findUnique.mockImplementation(async () => prisma.announcement.create.mock.results[0]?.value ?? created);
    const res = await svc.create({ title: 'T', type: 'BID_NOTICE', status: 'PUBLISHED', content: 'c',
      metadata: { method: '公开招标', openTime: '2099-01-01T00:00:00Z', deadline: '2098-12-30T00:00:00Z' } } as any, 'u1');
    expect(res.id).toBe('a1'); // 公告创建未被阻塞
    expect((res as any).projectSyncWarning).toBeTruthy();
    expect((res as any).projectSyncWarning).toContain('联动创建招标项目失败');
    expect(svc.syncBidProject).toHaveBeenCalled();
  });

  /** 建行后 get(result.id) 回同一对象——让 warning 随响应带回 */
  const publishBidNotice = async () => {
    const created = {
      id: 'a1', title: 'T', type: 'BID_NOTICE', status: 'PUBLISHED', content: 'c',
      publishDate: new Date(), metadata: { method: '公开招标', openTime: '2099-01-01T00:00:00Z', deadline: '2098-12-30T00:00:00Z' },
      relatedProjectCode: null, authorId: 'u1', companyId: null, companyName: null,
    };
    prisma.announcement.create.mockResolvedValue(created);
    prisma.announcement.findUnique.mockImplementation(async () => prisma.announcement.create.mock.results[0]?.value ?? created);
    return svc.create({ title: 'T', type: 'BID_NOTICE', status: 'PUBLISHED', content: 'c',
      metadata: { method: '公开招标', openTime: '2099-01-01T00:00:00Z', deadline: '2098-12-30T00:00:00Z' } } as any, 'u1');
  };

  // ── 2026-11-30 报错直出用户检查清单 漏点 9：发布成功的响应里不带原始异常 ──
  it('联动失败原因是中文业务提示 → 警示里带上这句原因（发布人照着改）', async () => {
    svc.syncBidProject.mockRejectedValue(new Error('截标须为开标前 10 分钟'));
    const res = await publishBidNotice();
    expect((res as any).projectSyncWarning).toContain('（截标须为开标前 10 分钟）');
  });

  it('联动失败原因是英文技术串（Prisma 调用错误、连接被拒）→ 警示里不带原文，原文只进日志', async () => {
    for (const raw of [
      'Invalid `prisma.bidProject.create()` invocation in\n/src/bid.service.ts:12:3\n  12 await tx.bidProject.create(',
      'connect ECONNREFUSED 10.0.0.5:5432',
    ]) {
      svc.logger.error.mockClear();
      svc.syncBidProject.mockRejectedValue(new Error(raw));
      const res = await publishBidNotice();
      const warning = (res as any).projectSyncWarning as string;
      // 发布人仍知道「发布成功但联动没成、接下来怎么办」；英文、堆栈路径、内部地址一律不在
      expect(warning).toContain('公告已发布');
      expect(warning).toMatch(/——.*管理员$/);
      expect(warning).not.toMatch(/[A-Za-z`]/);
      expect(warning).not.toContain('10.0.0.5');
      expect(svc.logger.error).toHaveBeenCalledWith(expect.stringContaining(raw));
    }
  });
});

describe('AnnouncementService — 对接专项 T4 发布赋码闸（自愈版，2026-10-20 缺码事故）', () => {
  const mk = async (
    proj: { id?: string; gbProcureCode: string | null; projectManagementItemId?: string | null } | null,
    gbCode?: any,
  ) => {
    const prisma: any = {
      bidProject: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue(proj) },
      announcement: {
        findUnique: jest.fn().mockResolvedValue({ id: 'a1', status: 'DRAFT', type: 'BID_NOTICE', relatedProjectCode: 'BID-1', metadata: {} }),
        findMany: jest.fn().mockResolvedValue([]), // 待发定时草稿互斥闸（2026-11-24）查同键待发草稿：无
        update: jest.fn().mockResolvedValue({ id: 'a1', status: 'PUBLISHED' }),
        create: jest.fn().mockResolvedValue({ id: 'a2', status: 'PUBLISHED' }),
      },
      bidDocument: { findUnique: jest.fn().mockResolvedValue(null) },
      // 终止项目发布闸（2026-11-16）：PMI 判定查询 mock（null=未终止 → 闸放行）
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const { AnnouncementService: Svc } = await import('./announcement.service');
    const service: any = new (Svc as any)(prisma, { summarize: jest.fn().mockResolvedValue('摘要') }, { syncFromAnnouncement: jest.fn().mockResolvedValue({}), ensureTenderAnalysis: jest.fn() }, undefined, undefined, undefined, gbCode);
    return { service, prisma };
  };

  it('update 转入 PUBLISHED 且关联项目缺码 → 自愈补码放行（缺码不再硬拦发布）', async () => {
    const gbCode = { backfillProcureCodeFor: jest.fn().mockResolvedValue({ gbProcureCode: '511510000261020004001', gbSectionCode: '511510000261020004001001' }) };
    const { service, prisma } = await mk({ id: 'bp-1', gbProcureCode: null, projectManagementItemId: 'pmi-1' }, gbCode);
    await service.update('a1', { status: 'PUBLISHED' } as any);
    expect(gbCode.backfillProcureCodeFor).toHaveBeenCalledWith({ id: 'bp-1', gbProcureCode: null, projectManagementItemId: 'pmi-1' });
    expect(prisma.announcement.update).toHaveBeenCalled(); // 发布未被拦截
  });

  it('自愈分配失败 → 400 GB_CODE_REQUIRED（文案指向补码脚本）', async () => {
    const gbCode = { backfillProcureCodeFor: jest.fn().mockRejectedValue(new Error('db down')) };
    const { service, prisma } = await mk({ id: 'bp-1', gbProcureCode: null }, gbCode);
    await expect(service.update('a1', { status: 'PUBLISHED' } as any))
      .rejects.toMatchObject({ response: { code: 'GB_CODE_REQUIRED' } });
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });

  it('缺码且 gbCode 未注入（防御兜底）→ 400 GB_CODE_REQUIRED', async () => {
    const { service } = await mk({ id: 'bp-1', gbProcureCode: null });
    await expect(service.update('a1', { status: 'PUBLISHED' } as any))
      .rejects.toMatchObject({ response: { code: 'GB_CODE_REQUIRED' } });
  });

  it('update 转入 PUBLISHED 且关联项目有码 → 放行（update 执行）', async () => {
    const { service, prisma } = await mk({ gbProcureCode: '511510000260909001001' });
    await service.update('a1', { status: 'PUBLISHED' } as any);
    expect(prisma.announcement.update).toHaveBeenCalled();
  });

  it('create 即 PUBLISHED 但无关联项目（POLICY 等）→ 不拦（findUnique 不被调）', async () => {
    const { service, prisma } = await mk({ gbProcureCode: null });
    await service.create({ title: '政策', content: 'x', type: 'POLICY' as any, status: 'PUBLISHED' } as any, 'u1');
    expect(prisma.bidProject.findUnique).not.toHaveBeenCalled();
  });
});

describe('W2 依法必招标示录入口（P1-4，2026-09-09）— guard 读 metadata.legalMandatory', () => {
  const mkSvc = async () => {
    const prisma: any = {
      announcement: {
        create: jest.fn().mockResolvedValue({ id: 'a1', title: 'T', type: 'BID_NOTICE', status: 'PUBLISHED', publishDate: new Date(), metadata: {}, relatedProjectCode: null, authorId: 'u1' }),
        findMany: jest.fn().mockResolvedValue([]), // 待发定时草稿互斥闸（2026-11-24）查同键待发草稿：无
        findUnique: jest.fn(),
        // 对方会话 919d5391：BID_NOTICE 直接发布也派生 publicityEnd（create 内二次 update）
        update: jest.fn().mockImplementation(async (_args: any) => ({ id: 'a1', publicityEnd: new Date(Date.now() + 3 * 86400000) })),
      },
      bidProject: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn() },
      // 终止项目发布闸（2026-11-16）：PMI 判定查询 mock（null=未终止 → 闸放行）
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
      // 非必招项目偏离留痕路径（deviated → supervisionLog）需要
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
    };
    const { AnnouncementService: Svc } = await import('./announcement.service');
    const svc: any = Object.create(Svc.prototype);
    svc.prisma = prisma;
    withLockTx(prisma); // 建行加锁事务（2026-11-24）
    svc.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
    svc.announcementAi = { summarize: jest.fn().mockResolvedValue('摘要') };
    svc.notificationService = undefined;
    svc.syncBidProject = jest.fn().mockResolvedValue({});
    // create 尾部 this.get(result.id) 需要 findUnique 回已建公告（create 首个 resolved 值）
    prisma.announcement.findUnique.mockImplementation(async () => prisma.announcement.create.mock.results[0]?.value);
    return { svc, prisma };
  };
  // 售标（发布）→ 开标仅 15 日：B-004 依法必招应拦；openTime 距今足够远（2099）供对照组
  const baseDto = (openTime: string, metadata: Record<string, unknown>) => ({
    title: 'T', content: 'c', type: 'BID_NOTICE', status: 'PUBLISHED',
    publishDate: new Date().toISOString(),
    metadata: { method: '公开招标', openTime, deadline: openTime, ...metadata },
  } as any);

  it('直建发布（无关联项目）+ metadata.legalMandatory=true + 售标→开标<20日 → 400 BID_TIMING_20D', async () => {
    const { svc } = await mkSvc();
    const openTime = new Date(Date.now() + 15 * 24 * 3600 * 1000).toISOString();
    await expect(svc.create(baseDto(openTime, { legalMandatory: true }), 'u1'))
      .rejects.toMatchObject({ response: { code: 'BID_TIMING_20D' } });
  });

  it('直建发布无 legalMandatory（集团非必招惯例）→ 放行（回归：24h 惯例不受影响）', async () => {
    const { svc, prisma } = await mkSvc();
    const openTime = new Date(Date.now() + 15 * 24 * 3600 * 1000).toISOString();
    await svc.create(baseDto(openTime, {}), 'u1');
    expect(prisma.announcement.create).toHaveBeenCalled();
  });

  it('validateMetadata 白名单保留 legalMandatory 布尔（不再剥落）', async () => {
    const { AnnouncementService: Svc } = await import('./announcement.service');
    const validated = (Svc as any).validateMetadata({ legalMandatory: true, method: '公开招标' });
    expect(validated.legalMandatory).toBe(true);
  });

  it('关联项目列优先：existing.legalMandatory=true（metadata 无标志）→ 仍拦 BID_TIMING_20D', async () => {
    const { svc, prisma } = await mkSvc();
    prisma.bidProject.findUnique.mockResolvedValue({ legalMandatory: true, gbProcureCode: '511510000260909001001', openTime: new Date(Date.now() + 15 * 24 * 3600 * 1000), downloadDeadline: null, deadline: new Date(Date.now() + 14 * 24 * 3600 * 1000) });
    const openTime = new Date(Date.now() + 15 * 24 * 3600 * 1000).toISOString();
    await expect(svc.create({ ...baseDto(openTime, {}), relatedProjectCode: 'TP-1' }, 'u1'))
      .rejects.toMatchObject({ response: { code: 'BID_TIMING_20D' } });
  });

  it('关联项目列优先：existing.legalMandatory=false + metadata.legalMandatory=true → 以列为准放行', async () => {
    const { svc, prisma } = await mkSvc();
    prisma.bidProject.findUnique.mockResolvedValue({ legalMandatory: false, gbProcureCode: '511510000260909001001', openTime: new Date(Date.now() + 15 * 24 * 3600 * 1000), downloadDeadline: null, deadline: new Date(Date.now() + 14 * 24 * 3600 * 1000) });
    const openTime = new Date(Date.now() + 15 * 24 * 3600 * 1000).toISOString();
    await svc.create({ ...baseDto(openTime, { legalMandatory: true }), relatedProjectCode: 'TP-1' }, 'u1');
    expect(prisma.announcement.create).toHaveBeenCalled();
  });
});

describe('AnnouncementService — 回收站体系（隐藏/下架/恢复，2026-09-26）', () => {
  let service: AnnouncementService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      announcement: { findUnique: jest.fn(), update: jest.fn(), count: jest.fn(), findMany: jest.fn() },
      bidDocument: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) }, // I-2：回收/下线清 supersede 链
      announcementHistory: { create: jest.fn().mockResolvedValue({}) },
      bidProject: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue(null) },
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnnouncementService,
        { provide: PrismaService, useValue: prisma },
        { provide: AnnouncementAiService, useValue: {} },
        { provide: SunshinePushService, useValue: { onPublish: jest.fn() } },
      ],
    }).compile();
    service = module.get(AnnouncementService);
  });

  const op = { operatorId: 'u1', operatorName: '张三' };

  it('I-2：回收/下线变更公告 → 清 supersededByAnnouncementId 反向链（变更视同撤销）', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', title: 't', type: 'CHANGE_NOTICE', status: 'PUBLISHED', metadata: {} });
    prisma.announcement.update.mockResolvedValue({ id: 'a1', title: 't', type: 'CHANGE_NOTICE', status: 'HIDDEN' });
    await service.hide('a1', {});
    expect(prisma.bidDocument.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { supersededByAnnouncementId: 'a1' },
        data: { supersededByAnnouncementId: null },
      }),
    );
  });

  it('hide：任意状态 → HIDDEN，metadata.recycle 记录原状态且保留其余键，历史记 HIDE', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', title: 't', type: 'POLICY', status: 'DRAFT', metadata: { foo: 1 } });
    prisma.announcement.update.mockResolvedValue({ id: 'a1', title: 't', type: 'POLICY', status: 'HIDDEN' });
    await expect(service.hide('a1', op)).resolves.toMatchObject({ status: 'HIDDEN' });
    const arg = prisma.announcement.update.mock.calls[0][0];
    expect(arg.data.status).toBe('HIDDEN');
    expect(arg.data.metadata).toMatchObject({ foo: 1, recycle: { from: 'DRAFT', action: 'HIDDEN' } });
    expect(prisma.announcementHistory.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: 'HIDE', announcementId: 'a1' }),
    }));
  });

  it('hide：已在回收站 → 409 ALREADY_IN_RECYCLE，零写入', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', title: 't', type: 'POLICY', status: 'HIDDEN', metadata: {} });
    await expect(service.hide('a1', op)).rejects.toMatchObject({ response: { code: 'ALREADY_IN_RECYCLE' } });
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });

  it('offline：已发布 → OFFLINE，recycle.from=PUBLISHED，历史记 OFFLINE', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', title: 't', type: 'BID_NOTICE', status: 'PUBLISHED', metadata: null });
    prisma.announcement.update.mockResolvedValue({ id: 'a1', title: 't', type: 'BID_NOTICE', status: 'OFFLINE' });
    await expect(service.offline('a1', op)).resolves.toMatchObject({ status: 'OFFLINE' });
    const arg = prisma.announcement.update.mock.calls[0][0];
    expect(arg.data.metadata.recycle).toMatchObject({ from: 'PUBLISHED', action: 'OFFLINE' });
    expect(prisma.announcementHistory.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: 'OFFLINE' }),
    }));
  });

  it('offline：任意状态可下架（v2 拍板）——草稿 → OFFLINE，from=DRAFT', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', title: 't', type: 'POLICY', status: 'DRAFT', metadata: null });
    prisma.announcement.update.mockResolvedValue({ id: 'a1', title: 't', type: 'POLICY', status: 'OFFLINE' });
    await expect(service.offline('a1', op)).resolves.toMatchObject({ status: 'OFFLINE' });
    expect(prisma.announcement.update.mock.calls[0][0].data.metadata.recycle).toMatchObject({ from: 'DRAFT', action: 'OFFLINE' });
  });

  it('restore（隐藏）：按 metadata.recycle.from 恢复并清除 recycle 键，历史记 RESTORE', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', title: 't', type: 'POLICY', status: 'HIDDEN', metadata: { recycle: { from: 'PUBLISHED', action: 'HIDDEN', at: 'x' }, foo: 2 } });
    prisma.announcement.update.mockResolvedValue({ id: 'a1', title: 't', type: 'POLICY', status: 'PUBLISHED' });
    await expect(service.restore('a1', op)).resolves.toMatchObject({ status: 'PUBLISHED' });
    const arg = prisma.announcement.update.mock.calls[0][0];
    expect(arg.data.status).toBe('PUBLISHED');
    expect(arg.data.metadata).toEqual({ foo: 2 });
    expect(prisma.announcementHistory.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: 'RESTORE' }),
    }));
  });

  it('restore：OFFLINE（已下架）→ 409 OFFLINE_NOT_RESTORABLE（下架为终态，v2 拍板）', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', title: 't', type: 'POLICY', status: 'OFFLINE', metadata: { recycle: { from: 'PUBLISHED', action: 'OFFLINE', at: 'x' } } });
    await expect(service.restore('a1', op)).rejects.toMatchObject({ response: { code: 'OFFLINE_NOT_RESTORABLE' } });
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });

  // ── 裁定1（2026-11-19 三门户审查）→ 2026-11-23 用户裁定收窄：回收站闸改为
  //    「已点开标确认（OPENING/EVALUATING）或已到开标时间」才禁收——BidProject.stage=SUBMIT
  //    只是投标侧进度标记，PMI 流程可能尚在专家抽取等前置步骤，截标前允许隐藏纠错 ──────
  it('hide：SUBMIT 且未到开标时间（PMI 尚在专家抽取等前置步骤）→ 放行（推翻 2026-11-19 SUBMIT 拦截）', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', title: 't', type: 'BID_NOTICE', status: 'PUBLISHED', relatedProjectCode: 'SWHI-XB-1', metadata: null });
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', openTime: new Date(Date.now() + 86_400_000) });
    prisma.announcement.update.mockResolvedValue({ id: 'a1', status: 'HIDDEN' });
    await expect(service.hide('a1', op)).resolves.toMatchObject({ status: 'HIDDEN' });
  });

  it('hide：SUBMIT 但已到开标时间 → 409 BID_IN_PROGRESS，零写入', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', title: 't', type: 'BID_NOTICE', status: 'PUBLISHED', relatedProjectCode: 'SWHI-XB-1', metadata: null });
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', openTime: new Date(Date.now() - 60_000) });
    await expect(service.hide('a1', op)).rejects.toMatchObject({ response: { code: 'BID_IN_PROGRESS' } });
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });

  it('hide：OPENING（已点开标确认）→ 409 BID_IN_PROGRESS，零写入', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', title: 't', type: 'BID_NOTICE', status: 'PUBLISHED', relatedProjectCode: 'SWHI-XB-1', metadata: null });
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'OPENING', openTime: new Date(Date.now() - 60_000) });
    await expect(service.hide('a1', op)).rejects.toMatchObject({ response: { code: 'BID_IN_PROGRESS' } });
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });

  it('offline：BID_NOTICE+PUBLISHED 且项目 EVALUATING → 409 BID_IN_PROGRESS（下架为终态，同拦）', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', title: 't', type: 'BID_NOTICE', status: 'PUBLISHED', relatedProjectCode: 'SWHI-XB-1', metadata: null });
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'EVALUATING' });
    await expect(service.offline('a1', op)).rejects.toMatchObject({ response: { code: 'BID_IN_PROGRESS' } });
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });

  it('hide：BID_NOTICE+PUBLISHED 但项目仅 DOWNLOAD → 放行（非投标进行中，v2 语义保留）', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', title: 't', type: 'BID_NOTICE', status: 'PUBLISHED', relatedProjectCode: 'SWHI-XB-1', metadata: null });
    prisma.bidProject.findUnique.mockResolvedValue({ stage: 'DOWNLOAD' });
    prisma.announcement.update.mockResolvedValue({ id: 'a1', status: 'HIDDEN' });
    await expect(service.hide('a1', op)).resolves.toMatchObject({ status: 'HIDDEN' });
  });

  it('hide：非 BID_NOTICE（POLICY）PUBLISHED → 不查项目直接放行（闸只护采购公告）', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', title: 't', type: 'POLICY', status: 'PUBLISHED', relatedProjectCode: 'x', metadata: null });
    prisma.announcement.update.mockResolvedValue({ id: 'a1', status: 'HIDDEN' });
    await expect(service.hide('a1', op)).resolves.toMatchObject({ status: 'HIDDEN' });
    expect(prisma.bidProject.findUnique).not.toHaveBeenCalled();
  });

  it('restore：from=PUBLISHED 但关联 PMI 已终止 → 静默降级还原为 DRAFT + 无条件拆弹定时发布（2026-11-16 终止闸不被回收站击穿）', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', title: 't', type: 'BID_NOTICE', status: 'HIDDEN', relatedProjectCode: 'SWHI-TP-1', metadata: { recycle: { from: 'PUBLISHED', action: 'HIDDEN', at: 'x' }, scheduledPublishDate: new Date(Date.now() + 86400000).toISOString() } });
    prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'TERMINATED' });
    prisma.announcement.update.mockResolvedValue({ id: 'a1', status: 'DRAFT' });
    await expect(service.restore('a1', op)).resolves.toMatchObject({ status: 'DRAFT' });
    const arg = prisma.announcement.update.mock.calls[0][0];
    expect(arg.data.status).toBe('DRAFT');
    // 终止降级下定时键即使未到期也拆（终止项目公告不得自动补发——超出常规「未到期保留」语义）
    expect(arg.data.metadata.scheduledPublishDate).toBeUndefined();
  });

  it('restore：from=PUBLISHED 且关联项目未终止 → 照常回 PUBLISHED（回归保护）', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', title: 't', type: 'BID_NOTICE', status: 'HIDDEN', relatedProjectCode: 'SWHI-TP-2', metadata: { recycle: { from: 'PUBLISHED', action: 'HIDDEN', at: 'x' } } });
    prisma.bidProject.findUnique.mockResolvedValue(null);
    prisma.announcement.update.mockResolvedValue({ id: 'a1', status: 'PUBLISHED' });
    await expect(service.restore('a1', op)).resolves.toMatchObject({ status: 'PUBLISHED' });
  });

  it('publicList：已下线（公示期满/ARCHIVED）出标题壳——剥正文/摘要 + titleOnly 标记；无公示期永不过期', async () => {
    const past = new Date(Date.now() - 86400000).toISOString();
    const future = new Date(Date.now() + 86400000).toISOString();
    prisma.announcement.count.mockResolvedValue(4);
    prisma.announcement.findMany.mockResolvedValue([
      { id: 'p1', title: '在公示期', type: 'BID_NOTICE', status: 'PUBLISHED', content: '<p>正文</p>', publicityEnd: future, metadata: {} },
      { id: 'p2', title: '公示期满', type: 'BID_NOTICE', status: 'PUBLISHED', content: '<p>正文</p>', publicityEnd: past, metadata: {}, summary: 's', aiSummary: 'a' },
      { id: 'p3', title: '政策无公示期', type: 'POLICY', status: 'PUBLISHED', content: '<p>正文</p>', metadata: {} },
      { id: 'p4', title: '存量归档', type: 'BID_NOTICE', status: 'ARCHIVED', content: '<p>正文</p>', metadata: {}, summary: 's' },
    ]);
    const res = await service.publicList({});
    expect(prisma.announcement.findMany.mock.calls[0][0].where.status).toEqual({ in: ['PUBLISHED', 'ARCHIVED'] });
    const by: any = Object.fromEntries(res.items.map((i: any) => [i.id, i]));
    expect(by.p1.titleOnly).toBeUndefined();
    expect(by.p1.content).toContain('正文');
    expect(by.p2.titleOnly).toBe(true);
    expect(by.p2.content).toBe('');
    expect(by.p2.summary).toBeNull();
    expect(by.p3.titleOnly).toBeUndefined();
    expect(by.p3.content).toContain('正文');
    expect(by.p4.titleOnly).toBe(true);
    // 2026-10-20：标题壳带归因——门户据此渲染「公示期已过」/「已下线」差异化提示
    expect(by.p2.offlinedReason).toBe('PUBLICITY_ENDED');
    expect(by.p4.offlinedReason).toBe('OFFLINED');
    expect(by.p1.offlinedReason).toBeUndefined();
  });

  it('getPublic：公示期满/ARCHIVED → 200 标题壳（offlinedReason 归因，不计浏览）；公示期内正常出全文', async () => {
    // 2026-10-20 用户裁定：点进去渲染「公示期已过/已下线」提示页——不再是 400 拒绝（直链也有标题元信息）
    prisma.announcement.findUnique.mockResolvedValue({ id: 'g1', title: 't', type: 'BID_NOTICE', status: 'PUBLISHED', content: 'c', publicityEnd: new Date(Date.now() - 86400000), dataClass: null, metadata: {} });
    await expect(service.getPublic('g1')).resolves.toMatchObject({ id: 'g1', titleOnly: true, offlinedReason: 'PUBLICITY_ENDED', content: '' });
    prisma.announcement.findUnique.mockResolvedValue({ id: 'g2', title: 't', type: 'BID_NOTICE', status: 'ARCHIVED', content: 'c', dataClass: null, metadata: {} });
    await expect(service.getPublic('g2')).resolves.toMatchObject({ id: 'g2', titleOnly: true, offlinedReason: 'OFFLINED' });
    expect(prisma.announcement.update).not.toHaveBeenCalled();
    prisma.announcement.findUnique.mockResolvedValue({ id: 'g3', title: 't', type: 'BID_NOTICE', status: 'PUBLISHED', content: 'c', publicityEnd: new Date(Date.now() + 86400000), dataClass: null, metadata: {} });
    prisma.announcement.update.mockResolvedValue({});
    await expect(service.getPublic('g3')).resolves.toMatchObject({ id: 'g3', content: '<p>c</p>' });
    // 2026-11-16 用户裁定：回收站（HIDDEN）公告 → 标题壳 RECYCLED——门户渲染「该公告已失效」红图标提示页
    prisma.announcement.findUnique.mockResolvedValue({ id: 'g6', title: 't', type: 'BID_NOTICE', status: 'HIDDEN', content: 'c', dataClass: null, metadata: {} });
    await expect(service.getPublic('g6')).resolves.toMatchObject({ id: 'g6', titleOnly: true, offlinedReason: 'RECYCLED', content: '' });
  });

  it('getPublic：保密级/定向非本人——公示期满也先过闸 400 NOT_PUBLIC（壳不裸出 metadata，2026-10-21 加固）', async () => {
    const past = new Date(Date.now() - 86400000);
    prisma.announcement.findUnique.mockResolvedValue({ id: 'g4', title: 't', type: 'BID_NOTICE', status: 'PUBLISHED', content: 'c', publicityEnd: past, dataClass: 'confidential', metadata: {} });
    await expect(service.getPublic('g4')).rejects.toMatchObject({ response: { code: 'NOT_PUBLIC' } });
    prisma.announcement.findUnique.mockResolvedValue({ id: 'g5', title: 't', type: 'BID_NOTICE', status: 'PUBLISHED', content: 'c', publicityEnd: past, dataClass: null, metadata: { visibility: 'RESTRICTED', restrictedSupplierIds: ['OTHER'] } });
    await expect(service.getPublic('g5')).rejects.toMatchObject({ response: { code: 'NOT_PUBLIC' } });
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });

  it('restore：from 缺失/非法 → 兜底 DRAFT', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', title: 't', type: 'POLICY', status: 'HIDDEN', metadata: null });
    prisma.announcement.update.mockResolvedValue({ id: 'a1', title: 't', type: 'POLICY', status: 'DRAFT' });
    await expect(service.restore('a1', op)).resolves.toMatchObject({ status: 'DRAFT' });
  });

  it('restore：不在回收站 → 409 NOT_IN_RECYCLE', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', title: 't', type: 'POLICY', status: 'PUBLISHED', metadata: null });
    await expect(service.restore('a1', op)).rejects.toMatchObject({ response: { code: 'NOT_IN_RECYCLE' } });
  });

  it('list：无 status 默认排除回收态；HIDDEN,OFFLINE 逗号查询只出回收站；单值不受影响', async () => {
    prisma.announcement.count.mockResolvedValue(0);
    prisma.announcement.findMany.mockResolvedValue([]);
    await service.list({});
    // 2026-10-16：默认「全部」排除草稿（草稿收纳进 KPI 弹窗），回收态照旧排除
    // 2026-11-16：默认改为 AND[OR] 组合——排除纯草稿、含定时待发布件（DRAFT+scheduledPublishDate）
    expect(prisma.announcement.findMany.mock.calls[0][0].where.AND).toEqual([
      expect.objectContaining({
        OR: [
          { status: { notIn: ['HIDDEN', 'OFFLINE', 'DRAFT'] } },
          { status: 'DRAFT', metadata: { path: ['scheduledPublishDate'], not: Prisma.DbNull } },
        ],
      }),
    ]);
    await service.list({ status: 'HIDDEN,OFFLINE' });
    expect(prisma.announcement.findMany.mock.calls[1][0].where.status).toEqual({ in: ['HIDDEN', 'OFFLINE'] });
    await service.list({ status: 'PUBLISHED' });
    expect(prisma.announcement.findMany.mock.calls[2][0].where.status).toBe('PUBLISHED');
    // 显式 status=DRAFT 仍可查（KPI 弹窗草稿列表数据源）
    await service.list({ status: 'DRAFT' });
    expect(prisma.announcement.findMany.mock.calls[3][0].where.status).toBe('DRAFT');
  });
});

describe('AnnouncementService — 正式盖章版引用校验（OFFICIAL_TENDER_MISMATCH，2026-09-27）', () => {
  const mk = async (prismaOverrides: Record<string, any> = {}) => {
    const prisma: any = {
      projectManagementItem: {
        findUnique: jest.fn().mockResolvedValue({ id: 'pmi-1', currentRound: 1 }),
      },
      bidProject: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue(null) }, // P1-2：resolver 消费——null=无关联（本组校验 03 指针，不需项目行）
      projectManagementStage: {
        findFirst: jest.fn().mockResolvedValue({ officialTenderAttachmentId: 'att-official' }),
      },
      attachment: {
        findUnique: jest.fn().mockResolvedValue({ objectKey: 'obj/official.docx' }),
      },
      ...prismaOverrides,
    };
    const { AnnouncementService } = await import('./announcement.service');
    const svc: any = Object.create(AnnouncementService.prototype);
    svc.prisma = prisma;
    withLockTx(prisma); // 建行加锁事务（2026-11-24）
    return { svc, prisma };
  };

  it('objectKey 与 03 指针一致 → 放行', async () => {
    const { svc } = await mk();
    await expect(
      svc.assertOfficialTenderReference({ selectedTenderObjectKey: 'obj/official.docx' }, 'SWHI-JJ-1'),
    ).resolves.toBeUndefined();
  });

  it('objectKey 与指针不一致（绕过 04 向导直发）→ 400 OFFICIAL_TENDER_MISMATCH', async () => {
    const { svc } = await mk();
    await expect(
      svc.assertOfficialTenderReference({ selectedTenderObjectKey: 'obj/任意其他文件.docx' }, 'SWHI-JJ-1'),
    ).rejects.toMatchObject({ response: { code: 'OFFICIAL_TENDER_MISMATCH' } });
  });

  it('指针为空但 metadata 带引用 → 400（未标记不得引用——与 04 向导「无指针不引用」口径互斥）', async () => {
    const { svc } = await mk({
      projectManagementStage: { findFirst: jest.fn().mockResolvedValue({ officialTenderAttachmentId: null }) },
    });
    await expect(
      svc.assertOfficialTenderReference({ selectedTenderObjectKey: 'obj/official.docx' }, 'SWHI-JJ-1'),
    ).rejects.toMatchObject({ response: { code: 'OFFICIAL_TENDER_MISMATCH' } });
  });

  it('无 selectedTenderObjectKey → 跳过校验（不引用不校验，PMI 不查）', async () => {
    const { svc, prisma } = await mk();
    await expect(svc.assertOfficialTenderReference({}, 'SWHI-JJ-1')).resolves.toBeUndefined();
    expect(prisma.projectManagementItem.findUnique).not.toHaveBeenCalled();
  });

  it('relatedProjectCode 缺失（无项目关联）→ 跳过校验', async () => {
    const { svc, prisma } = await mk();
    await expect(svc.assertOfficialTenderReference({ selectedTenderObjectKey: 'obj/official.docx' }, null)).resolves.toBeUndefined();
    expect(prisma.projectManagementItem.findUnique).not.toHaveBeenCalled();
  });

  it('projectCode 定位不到 PMI（手工公告/历史编号）→ 跳过校验', async () => {
    const { svc } = await mk({
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
    });
    await expect(svc.assertOfficialTenderReference({ selectedTenderObjectKey: 'obj/official.docx' }, 'OLD-1')).resolves.toBeUndefined();
  });

  it('指针查找 round 感知：currentRound=2 → findFirst 带 round:2（多轮不误读 round-1 行）', async () => {
    const { svc, prisma } = await mk({
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue({ id: 'pmi-1', currentRound: 2 }) },
    });
    await svc.assertOfficialTenderReference({ selectedTenderObjectKey: 'obj/official.docx' }, 'SWHI-JJ-1');
    expect(prisma.projectManagementStage.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ stageKey: 'TENDER_DOCUMENT', round: 2 }) }),
    );
  });

  it('create 前置校验：BID_NOTICE 即时发布 + 引用不一致 → 400 且不建行（无孤儿公告）', async () => {
    const { svc, prisma } = await mk({
      bidProject: { findFirst: jest.fn().mockResolvedValue({ gbProcureCode: 'GB-1' }), findUnique: jest.fn().mockResolvedValue({ gbProcureCode: 'GB-1' }) }, // P1-2：resolver 经 PMI 走 findFirst
    });
    prisma.announcement = { create: jest.fn() };
    svc.announcementAi = { summarize: jest.fn().mockResolvedValue('摘要'), looksLikePromptLeak: jest.fn().mockReturnValue(false) };
    await expect(
      svc.create({
        title: 'T', type: 'BID_NOTICE', status: 'PUBLISHED', content: 'c',
        relatedProjectCode: 'SWHI-JJ-1',
        metadata: { selectedTenderObjectKey: 'obj/wrong.docx' },
      } as any, 'u1'),
    ).rejects.toMatchObject({ response: { code: 'OFFICIAL_TENDER_MISMATCH' } });
    expect(prisma.announcement.create).not.toHaveBeenCalled();
  });
});

describe('AnnouncementService — supplierList 供应商视角（公开 ∪ 定向命中，2026-09-29 spec）', () => {
  let service: AnnouncementService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) }, // P1-2：轮次收口 resolver 先查 PMI（null→回退编码直查）
      announcement: { count: jest.fn(), findMany: jest.fn() },
      // 公司隔离（2026-10-20）：默认归属 co-mine（APPROVED）
      supplierCompanyLink: { findMany: jest.fn().mockResolvedValue([{ companyId: 'co-mine' }]) },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnnouncementService,
        { provide: PrismaService, useValue: prisma },
        { provide: AnnouncementAiService, useValue: {} },
        { provide: SunshinePushService, useValue: { onPublish: jest.fn() } },
      ],
    }).compile();
    service = module.get(AnnouncementService);
  });

  it('定向公告命中本供应商 → 出现且 visibility=RESTRICTED、剥 bidDocument、total 透传', async () => {
    prisma.announcement.count.mockResolvedValue(1);
    prisma.announcement.findMany.mockResolvedValue([{
      id: 'a1', status: 'PUBLISHED', publicityEnd: null,
      metadata: { visibility: 'RESTRICTED', restrictedSupplierIds: ['S1'] },
      content: '<p>正文</p>', bidDocument: { id: 'bd' },
    }]);

    const res = await service.supplierList({}, 'S1');

    expect(res.total).toBe(1);
    expect(res.items).toHaveLength(1);
    expect(res.items[0].visibility).toBe('RESTRICTED');
    expect(res.items[0]).not.toHaveProperty('bidDocument');
    expect(res.items[0].content).toContain('<p>');
  });

  it('公开公告（无 visibility 键的存量行）→ 照常出现且 visibility=PUBLIC', async () => {
    prisma.announcement.count.mockResolvedValue(1);
    prisma.announcement.findMany.mockResolvedValue([{
      id: 'a2', status: 'PUBLISHED', publicityEnd: null,
      metadata: { category: 'failed_bid' }, content: 'x', bidDocument: null,
    }]);

    const res = await service.supplierList({}, 'S1');

    expect(res.items[0].visibility).toBe('PUBLIC');
  });

  it('公示期满的定向公告 → 仅标题壳（content 置空 + titleOnly=true）', async () => {
    prisma.announcement.count.mockResolvedValue(1);
    prisma.announcement.findMany.mockResolvedValue([{
      id: 'a3', status: 'PUBLISHED', publicityEnd: new Date(Date.now() - 86400000),
      metadata: { visibility: 'RESTRICTED', restrictedSupplierIds: ['S1'] },
      content: '<p>正文</p>', bidDocument: null,
    }]);

    const res = await service.supplierList({}, 'S1');

    expect(res.items[0].titleOnly).toBe(true);
    expect(res.items[0].content).toBe('');
  });

  it('公司隔离（2026-10-20）：主查询 AND 注入 归属公司∪平台级∪定向白名单豁免；无 APPROVED 归属仅剩平台级', async () => {
    prisma.supplierCompanyLink.findMany.mockResolvedValue([{ companyId: 'co-mine' }]);
    prisma.announcement.findMany.mockImplementation((args: any) => {
      if (args?.select?.id) return [
        // 跨公司定向公告但白名单点名本人 → 公司闸豁免（显式点名 > 公司归属）
        { id: 'r9', metadata: { visibility: 'RESTRICTED', restrictedSupplierIds: ['S1'] } },
        { id: 'r8', metadata: { visibility: 'RESTRICTED', restrictedSupplierIds: ['OTHER'] } },
      ];
      return [];
    });
    prisma.announcement.count.mockResolvedValue(0);

    await service.supplierList({}, 'S1');
    const mainWhere = prisma.announcement.findMany.mock.calls[1][0].where;
    const companyOr = (mainWhere.AND as any[]).find((c: any) => Array.isArray(c.OR))?.OR;
    expect(companyOr).toEqual([
      { companyId: { in: ['co-mine'] } },
      { companyId: null },
      { id: { in: ['r9'] } },
    ]);
    // 非本人的定向仍走 notIn 排除
    expect(mainWhere.id).toEqual({ notIn: ['r8'] });

    // 无 APPROVED 归属（注册必填公司但 PENDING 未批）→ 公司集为空，仅平台级 + 白名单命中
    prisma.supplierCompanyLink.findMany.mockResolvedValue([]);
    await service.supplierList({}, 'S1');
    const mainWhere2 = prisma.announcement.findMany.mock.calls[3][0].where;
    const companyOr2 = (mainWhere2.AND as any[]).find((c: any) => Array.isArray(c.OR))?.OR;
    expect(companyOr2).toEqual([
      { companyId: { in: [] } },
      { companyId: null },
      { id: { in: ['r9'] } },
    ]);
  });

  it('查询闸：预取 RESTRICTED 集合判归属，主查询 notIn 排除不属于本人的定向；公开级 dataClass 口径保留', async () => {
    // 预取返回两条定向：r1 给别家（应排除）、r2 含 S9（应保留）
    prisma.announcement.findMany.mockImplementation((args: any) => {
      // 第一次调用 = 预取定向集合（select 仅 id/metadata）；第二次 = 主查询
      if (args?.select?.id) return [
        { id: 'r1', metadata: { visibility: 'RESTRICTED', restrictedSupplierIds: ['OTHER'] } },
        { id: 'r2', metadata: { visibility: 'RESTRICTED', restrictedSupplierIds: ['S9', 'X'] } },
      ];
      return [];
    });
    prisma.announcement.count.mockResolvedValue(0);

    await service.supplierList({ search: '钻机' }, 'S9');

    const preWhere = prisma.announcement.findMany.mock.calls[0][0].where;
    expect(JSON.stringify(preWhere)).toContain('RESTRICTED');
    expect(preWhere.status).toEqual({ in: ['PUBLISHED', 'ARCHIVED'] });

    const mainWhere = prisma.announcement.findMany.mock.calls[1][0].where;
    expect(mainWhere.id).toEqual({ notIn: ['r1'] });          // 只排除不属于自己的
    expect(mainWhere.status).toEqual({ in: ['PUBLISHED', 'ARCHIVED'] });
    expect(JSON.stringify(mainWhere)).toContain('dataClass'); // publicVisibilityOnly 同口径
  });
});

describe('AnnouncementService — search 字段覆盖 relatedProjectCode（2026-10-14 项目编号可搜）', () => {
  let service: AnnouncementService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) }, // P1-2：轮次收口 resolver 先查 PMI（null→回退编码直查）
      announcement: { count: jest.fn(), findMany: jest.fn(), groupBy: jest.fn() },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnnouncementService,
        { provide: PrismaService, useValue: prisma },
        { provide: AnnouncementAiService, useValue: {} },
        { provide: SunshinePushService, useValue: { onPublish: jest.fn() } },
      ],
    }).compile();
    service = module.get(AnnouncementService);
  });

  it('list({search}) → where.OR 含 relatedProjectCode contains（insensitive）', async () => {
    prisma.announcement.count.mockResolvedValue(0);
    prisma.announcement.findMany.mockResolvedValue([]);

    await service.list({ search: 'SWZB-2026' });

    const where = prisma.announcement.findMany.mock.calls[0][0].where;
    expect(where.OR).toEqual([
      { title: { contains: 'SWZB-2026', mode: 'insensitive' } },
      { content: { contains: 'SWZB-2026', mode: 'insensitive' } },
      { relatedProjectCode: { contains: 'SWZB-2026', mode: 'insensitive' } },
    ]);
  });

  it('companyCounts({search}) → 同口径（公司分组计数不漏项目编号命中）', async () => {
    prisma.announcement.groupBy.mockResolvedValue([]);

    await service.companyCounts({ search: 'SWZB-2026' });

    const where = prisma.announcement.groupBy.mock.calls[0][0].where;
    expect(where.OR).toContainEqual({ relatedProjectCode: { contains: 'SWZB-2026', mode: 'insensitive' } });
  });

  it('publicList({search}) → 透传同口径（:3002/:3004 公开端项目编号可搜）', async () => {
    prisma.announcement.count.mockResolvedValue(0);
    prisma.announcement.findMany.mockResolvedValue([]);

    await service.publicList({ search: 'SWZB-2026' });

    const where = prisma.announcement.findMany.mock.calls[0][0].where;
    expect(where.OR).toContainEqual({ relatedProjectCode: { contains: 'SWZB-2026', mode: 'insensitive' } });
  });
});

describe('AnnouncementService — 直接采购公告发布不提前回填中标单位（2026-10-16）', () => {
  it('发布联动 → 拟定供应商入 BidSupplier 参与名单，PMI.awardedSupplier 不被写入（中标单位应开标评标后才获取）', async () => {
    const bidService = { syncFromAnnouncement: jest.fn() };
    const prisma: any = {
      projectManagementItem: {
        findUnique: jest.fn().mockResolvedValue({ id: 'pmi-1', projectCode: 'ZJ-2026001' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      bidProject: { findFirst: jest.fn().mockResolvedValue({ id: 'bp-1', projectCode: 'ZJ-BP1', projectManagementItemId: 'pmi-1' }) },
      bidDocument: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
      supplier: { findFirst: jest.fn().mockResolvedValue(null) },
      bidSupplier: { upsert: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      supplierBidIntent: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
    const { AnnouncementService: Svc } = await import('./announcement.service');
    const service: any = new (Svc as any)(prisma, {}, bidService, {});

    await service.syncBidProject('ann1', {
      id: 'ann1', title: '直接采购公告', publishDate: new Date(),
      relatedProjectCode: 'ZJ-2026001',
      metadata: { method: '直接采购', supplierName: '重庆蜀通岩土工程有限公司' },
    });

    // 参与名单保留：拟定供应商在「供应商参与」区块可见，且是邀请自动化的载体
    expect(prisma.bidSupplier.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { projectId_supplierName: { projectId: 'bp-1', supplierName: '重庆蜀通岩土工程有限公司' } },
      }),
    );
    // 中标单位不得在发布公告时点被回填——评标结果回写（bidService）/定标审批表/中标通知书才是合法时点
    expect(prisma.projectManagementItem.updateMany).not.toHaveBeenCalled();
  });
});

describe('AnnouncementService — 公示止点一律按实际填写（2026-11-24 用户裁定「不允许强加 3 天」；SWHI-GK-2026112002 实录）', () => {
  // 固定发布时刻：生产实录 11-20 发布，旧 +3 天兜底 11-23 到期 → 11-24 公开端误显「公示期满」
  const publishDate = new Date('2026-11-20T06:00:00.000Z');

  /** W2 式精简夹具：syncBidProject/通知钩子覆写，只留公示止点写路径的断言面 */
  const mkSvc = (row: Record<string, any>) => {
    const prisma: any = {
      announcement: {
        create: jest.fn().mockResolvedValue(row),
        update: jest.fn().mockImplementation(async (args: any) => ({ ...row, ...args.data })),
        findUnique: jest.fn().mockResolvedValue(row),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      bidProject: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
    };
    const service: any = new (AnnouncementService as any)(prisma, { summarize: jest.fn(), looksLikePromptLeak: jest.fn().mockReturnValue(false) }, undefined, undefined, undefined, undefined);
    service.syncBidProject = jest.fn().mockResolvedValue({});
    service.notifySuppliersOnPublish = jest.fn().mockResolvedValue(undefined);
    return { service, prisma };
  };

  const publicityWrite = (prisma: any) =>
    prisma.announcement.update.mock.calls.find((c: any[]) => c[0]?.data?.publicityEnd !== undefined);

  it('create 即发布：公示止点取编写公示期限（止）metadata.announcementEnd（东八区解析），不再 +3 天', async () => {
    const row = {
      id: 'a1', type: 'BID_NOTICE', status: 'PUBLISHED', publishDate,
      publicityEnd: null, relatedProjectCode: 'SWHI-GK-2026112002',
      metadata: { method: '公开招标', announcementEnd: '2026-12-10T23:59' }, authorId: 'u1',
    };
    const { service, prisma } = mkSvc(row);

    await service.create({
      title: '招标公告 — 公司职工工装', content: 'c', type: 'BID_NOTICE', status: 'PUBLISHED',
      publishDate: publishDate.toISOString(), metadata: { method: '公开招标', announcementEnd: '2026-12-10T23:59' },
    } as any);

    const write = publicityWrite(prisma);
    expect(write).toBeTruthy();
    // datetime-local 无时区串按东八区解析（2026-10-29 审计 C 口径），20 天公示期原样生效
    expect((write[0].data.publicityEnd as Date).getTime()).toBe(new Date('2026-12-10T23:59+08:00').getTime());
  });

  it('metadata.announcementEnd 缺失 → 不再强加 +3 天：不设止点（publicityEnd 保持 null，永不下线）', async () => {
    const row = {
      id: 'a2', type: 'BID_NOTICE', status: 'PUBLISHED', publishDate,
      publicityEnd: null, relatedProjectCode: null, metadata: {}, authorId: 'u1',
    };
    const { service, prisma } = mkSvc(row);

    await service.create({
      title: '招标公告', content: 'c', type: 'BID_NOTICE', status: 'PUBLISHED',
      publishDate: publishDate.toISOString(), metadata: {},
    } as any);

    // 2026-11-24 用户裁定「不允许强加为 3 天」：未填写 → 不写止点
    expect(publicityWrite(prisma)).toBeFalsy();
  });

  it('update 草稿转发布（定时发布链路）：草稿 metadata.announcementEnd 保留并派生止点', async () => {
    const endStr = '2026-12-10T23:59';
    const row = {
      id: 'a3', title: '招标公告 — 公司职工工装', content: 'c', type: 'BID_NOTICE', status: 'DRAFT', publishDate,
      publicityEnd: null, relatedProjectCode: null,
      metadata: { method: '公开招标', scheduledPublishDate: '2026-11-21T09:00', announcementEnd: endStr }, authorId: 'u1',
    };
    const { service, prisma } = mkSvc(row);

    await service.update('a3', { status: 'PUBLISHED', publishDate: publishDate.toISOString() } as any);

    const write = publicityWrite(prisma);
    expect(write).toBeTruthy();
    expect((write[0].data.publicityEnd as Date).getTime()).toBe(new Date(`${endStr}+08:00`).getTime());
  });

  it('WIN_NOTICE（GB/T 7.5.2 法定轨，无填写面）未填写 → 维持三个日历日（confirmWinnerNotice 对 null 恒判「未满」，死锁防御）', async () => {
    const row = {
      id: 'a4', type: 'WIN_NOTICE', status: 'PUBLISHED', publishDate,
      publicityEnd: null, relatedProjectCode: null, metadata: {}, authorId: 'u1',
    };
    const { service, prisma } = mkSvc(row);

    await service.create({
      title: '成交公告', content: 'c', type: 'WIN_NOTICE', status: 'PUBLISHED',
      publishDate: publishDate.toISOString(), metadata: {},
    } as any);

    const write = publicityWrite(prisma);
    expect(write).toBeTruthy();
    expect((write[0].data.publicityEnd as Date).getTime()).toBe(new Date('2026-11-23T06:00:00.000Z').getTime());
  });

  it('WIN_NOTICE 填写了公示期限（止）→ 按实际填写，不用法定缺省', async () => {
    const row = {
      id: 'a5', type: 'WIN_NOTICE', status: 'PUBLISHED', publishDate,
      publicityEnd: null, relatedProjectCode: null,
      metadata: { announcementEnd: '2026-12-05T17:00' }, authorId: 'u1',
    };
    const { service, prisma } = mkSvc(row);

    await service.create({
      title: '成交公告', content: 'c', type: 'WIN_NOTICE', status: 'PUBLISHED',
      publishDate: publishDate.toISOString(), metadata: { announcementEnd: '2026-12-05T17:00' },
    } as any);

    const write = publicityWrite(prisma);
    expect(write).toBeTruthy();
    expect((write[0].data.publicityEnd as Date).getTime()).toBe(new Date('2026-12-05T17:00+08:00').getTime());
  });
});

describe('AnnouncementService — 发布向导中标公告（WIN_BID_NOTICE）公示期与中标候选人链接（2026-10-19）', () => {
  const generatedAt = new Date('2026-09-28T08:00:00.000Z');
  const publishDate = new Date('2026-10-19T02:00:00.000Z');

  /** create/update 共用的候选人链路 mock：PMI 业务编号 → BidProject → 评标结果 */
  const makePrisma = () => ({
    projectManagementItem: {
      findUnique: jest.fn().mockImplementation((args: any) =>
        args.where?.projectCode === 'ZJ-2026001'
          ? Promise.resolve({ id: 'pmi-1' })
          : Promise.resolve(null),
      ),
    },
    bidProject: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue({ id: 'bp-1', gbProcureCode: '511000002026000001001' }), // P1-2：resolver 经 PMI 命中此行——补码免入无码分支（本组不测赋码闸）
    },
    bidEvaluationResult: {
      findMany: jest.fn().mockResolvedValue([
        { rank: 1, supplierName: '四川水发建设有限公司', bidPrice: 1539500, totalScore: 92.5, recommended: true, generatedAt, winner: true },
        { rank: 2, supplierName: '中科院成都信息技术股份有限公司', bidPrice: 1560000, totalScore: 88.1, recommended: true, generatedAt, winner: false },
        { rank: 3, supplierName: '四川省通信产业服务有限公司', bidPrice: 1580000, totalScore: 85.3, recommended: false, generatedAt, winner: false },
      ]),
    },
    announcement: {
      create: jest.fn(),
      update: jest.fn(),
      findUnique: jest.fn().mockResolvedValue({ metadata: { publicityPeriod: '3天' } }),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      groupBy: jest.fn().mockResolvedValue([]),
    },
  });

  const makeSvc = (prisma: any) => {
    const announcementAi: any = { summarize: jest.fn(), looksLikePromptLeak: jest.fn().mockReturnValue(false) };
    const service: any = new (AnnouncementService as any)(withLockTx(prisma), announcementAi, undefined, undefined, undefined, undefined);
    return service;
  };

  it('create 直接发布缺公示起止 → 400 PUBLICITY_PERIOD_REQUIRED（2026-11-13 裁定推翻兜底顺延）', async () => {
    const prisma: any = makePrisma();
    const service = makeSvc(prisma);

    await expect(service.create({
      title: '中标公告：智慧水务平台建设', content: '公告正文',
      type: 'WIN_BID_NOTICE', status: 'PUBLISHED',
      relatedProjectCode: 'ZJ-2026001', aiSummary: '测试摘要',
    })).rejects.toMatchObject({ response: { code: 'PUBLICITY_PERIOD_REQUIRED' } });
    expect(prisma.announcement.create).not.toHaveBeenCalled();
  });

  it('create 直接发布带齐起止 → 直供落库不兜底，metadata 落 winCandidates（winner=rank1 推荐）', async () => {
    const prisma: any = makePrisma();
    const chosenEnd = new Date(publishDate.getTime() + 5 * 86400000);
    prisma.announcement.create.mockResolvedValue({
      id: 'ann-wb-1', type: 'WIN_BID_NOTICE', status: 'PUBLISHED',
      publishDate, publicityEnd: chosenEnd, relatedProjectCode: 'ZJ-2026001',
      metadata: { publicityPeriod: '5天', announcementStart: '2026-10-19T10:00' },
    });
    const service = makeSvc(prisma);

    const result = await service.create({
      title: '中标公告：智慧水务平台建设', content: '公告正文',
      type: 'WIN_BID_NOTICE', status: 'PUBLISHED',
      relatedProjectCode: 'ZJ-2026001', aiSummary: '测试摘要',
      publishDate: publishDate.toISOString(),
      publicityEnd: chosenEnd.toISOString(),
      metadata: { publicityPeriod: '5天', announcementStart: '2026-10-19T10:00' },
    });

    // 2026-11-13 用户裁定「必须填写起止，不需要兜底」：直供止点原样保留，无顺延写
    expect(result.publicityEnd?.getTime()).toBe(chosenEnd.getTime());
    // 中标候选人链接：rank1 推荐为确认中标人，候选全量随公告留档（保留既有 metadata 键）
    const linkage = prisma.announcement.update.mock.calls.find((c: any[]) => c[0].data.metadata?.winCandidates)!;
    expect(linkage[0].data.publicityEnd).toBeUndefined();
    expect(linkage[0].data.metadata.winCandidates.winner).toMatchObject({ rank: 1, supplierName: '四川水发建设有限公司' });
    expect(linkage[0].data.metadata.winCandidates.candidates).toHaveLength(3);
    expect(linkage[0].data.metadata.winCandidates.candidates[0]).toMatchObject({ supplierName: '四川水发建设有限公司', recommended: true, winner: true });
    // 2026-12-08 多家中标：winners 全集随公告留档（单家=首位一行）
    expect(linkage[0].data.metadata.winCandidates.winners).toEqual([
      { rank: 1, supplierName: '四川水发建设有限公司', bidPrice: 1539500 },
    ]);
  });

  it('update 草稿转发布缺起止 → 400 PUBLICITY_PERIOD_REQUIRED（定时发布路径同闸）', async () => {
    const prisma: any = makePrisma();
    prisma.announcement.findUnique.mockResolvedValue({
      id: 'ann-wb-2', title: '中标公告：智慧水务平台建设', content: '公告正文',
      type: 'WIN_BID_NOTICE', status: 'DRAFT', publishDate,
      publicityEnd: null, relatedProjectCode: 'ZJ-2026001',
      metadata: { scheduledPublishDate: '2026-10-19T02:00:00.000Z' }, authorId: 'u1',
    });
    const service = makeSvc(prisma);

    await expect(service.update('ann-wb-2', { status: 'PUBLISHED', publishDate: publishDate.toISOString() }))
      .rejects.toMatchObject({ response: { code: 'PUBLICITY_PERIOD_REQUIRED' } });
  });

  it('update 草稿转发布带齐起止 → 候选人照常链接、无兜底顺延写', async () => {
    const prisma: any = makePrisma();
    const chosenEnd = new Date(publishDate.getTime() + 5 * 86400000);
    prisma.announcement.findUnique.mockResolvedValue({
      id: 'ann-wb-2', title: '中标公告：智慧水务平台建设', content: '公告正文',
      type: 'WIN_BID_NOTICE', status: 'DRAFT', publishDate,
      publicityEnd: chosenEnd, relatedProjectCode: 'ZJ-2026001',
      metadata: { announcementStart: '2026-10-19T10:00' }, authorId: 'u1',
    });
    prisma.announcement.update.mockImplementation(async (args: any) => ({
      id: 'ann-wb-2', type: 'WIN_BID_NOTICE', publishDate, publicityEnd: chosenEnd,
      relatedProjectCode: 'ZJ-2026001', status: 'PUBLISHED', title: '中标公告：智慧水务平台建设',
      metadata: { announcementStart: '2026-10-19T10:00' },
      ...args.data,
    }));
    const service = makeSvc(prisma);

    await service.update('ann-wb-2', { status: 'PUBLISHED', publishDate: publishDate.toISOString() });

    const publicityWrite = prisma.announcement.update.mock.calls.find(
      (c: any[]) => c[0]?.data?.publicityEnd !== undefined,
    );
    expect(publicityWrite).toBeFalsy(); // 2026-11-13：库中已有直供止点，不再兜底顺延
    const linkage = prisma.announcement.update.mock.calls.find(
      (c: any[]) => c[0]?.data?.metadata?.winCandidates,
    );
    expect(linkage[0].data.metadata.winCandidates.winner).toMatchObject({ supplierName: '四川水发建设有限公司' });
  });

  it('无关联项目编号 → 不做候选人链接，带齐起止直供（登记制公告不报错）', async () => {
    const prisma: any = makePrisma();
    const chosenEnd = new Date(publishDate.getTime() + 5 * 86400000);
    prisma.announcement.create.mockResolvedValue({
      id: 'ann-wb-3', type: 'WIN_BID_NOTICE', status: 'PUBLISHED',
      publishDate, publicityEnd: chosenEnd, relatedProjectCode: null,
      metadata: { announcementStart: '2026-10-19T10:00' },
    });
    const service = makeSvc(prisma);

    await service.create({
      title: '中标公告（无项目关联）', content: '正文',
      type: 'WIN_BID_NOTICE', status: 'PUBLISHED', aiSummary: '测试摘要',
      publishDate: publishDate.toISOString(),
      publicityEnd: chosenEnd.toISOString(),
      metadata: { announcementStart: '2026-10-19T10:00' },
    });

    expect(prisma.projectManagementItem.findUnique).not.toHaveBeenCalled();
    // 2026-11-13：无兜底写；无关联项目亦无候选人链接——零 update
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });
});

describe('AnnouncementService — 发布赋码闸 assertGbCodeIfLinked（自愈版 e2cbf0c3，2026-10-21 锁定）', () => {
  const mk = async (prismaOverrides: Record<string, any> = {}, gbCode?: any) => {
    const prisma: any = {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) }, // P1-2：轮次收口 resolver 先查 PMI（null→回退编码直查）
      bidProject: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn() },
      ...prismaOverrides,
    };
    const { AnnouncementService } = await import('./announcement.service');
    const svc: any = Object.create(AnnouncementService.prototype);
    svc.prisma = prisma;
    withLockTx(prisma); // 建行加锁事务（2026-11-24）
    svc.gbCode = gbCode;
    svc.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    return { svc, prisma };
  };

  it('无关联项目（POLICY/PLATFORM 或编号未命中）→ 不拦', async () => {
    const { svc, prisma } = await mk();
    prisma.bidProject.findUnique.mockResolvedValue(null);
    await expect(svc.assertGbCodeIfLinked(null)).resolves.toBeUndefined();
    await expect(svc.assertGbCodeIfLinked('GK-NOT-EXIST')).resolves.toBeUndefined();
    expect(prisma.bidProject.findUnique).toHaveBeenCalledTimes(1);
  });

  it('项目已有码 → 不拦（不触碰分配器）', async () => {
    const gbCode = { backfillProcureCodeFor: jest.fn() };
    const { svc, prisma } = await mk({}, gbCode);
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', gbProcureCode: '511000002026000001001' });
    await expect(svc.assertGbCodeIfLinked('GK-1')).resolves.toBeUndefined();
    expect(gbCode.backfillProcureCodeFor).not.toHaveBeenCalled();
  });

  it('无码 + 自愈成功（分配器现场补码）→ 放行且 warn 留痕', async () => {
    const gbCode = { backfillProcureCodeFor: jest.fn().mockResolvedValue({ gbProcureCode: '511000002026000002001' }) };
    const { svc, prisma } = await mk({}, gbCode);
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', gbProcureCode: null });
    await expect(svc.assertGbCodeIfLinked('GK-2')).resolves.toBeUndefined();
    expect(gbCode.backfillProcureCodeFor).toHaveBeenCalledWith({ id: 'p1', gbProcureCode: null });
    expect(svc.logger.warn).toHaveBeenCalled();
  });

  it('无码 + 分配器抛错 → 硬拦 400 GB_CODE_REQUIRED（自愈失败路径，e2e 无法稳定构造故单测锁定）', async () => {
    const gbCode = { backfillProcureCodeFor: jest.fn().mockRejectedValue(new Error('allocator down')) };
    const { svc, prisma } = await mk({}, gbCode);
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', gbProcureCode: null });
    await expect(svc.assertGbCodeIfLinked('GK-3')).rejects.toMatchObject({ response: { code: 'GB_CODE_REQUIRED' } });
    expect(svc.logger.warn).toHaveBeenCalled();
  });

  it('无码 + 分配器未注入（@Optional 直构形态）→ 硬拦 400 GB_CODE_REQUIRED', async () => {
    const { svc, prisma } = await mk();
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', gbProcureCode: null });
    await expect(svc.assertGbCodeIfLinked('GK-4')).rejects.toMatchObject({ response: { code: 'GB_CODE_REQUIRED' } });
  });
});

describe('定时发布稳健性（2026-10-29 审计 B/C/E）', () => {
  const makePrisma = () => ({
    announcement: {
      findUnique: jest.fn(),
      update: jest.fn(),
      create: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
    announcementHistory: { create: jest.fn().mockResolvedValue({}) },
    notification: { create: jest.fn().mockResolvedValue({}) },
    supplier: { findMany: jest.fn().mockResolvedValue([]) },
    supplierCompanyLink: { findMany: jest.fn().mockResolvedValue([]) },
  });
  // 构造器按位传参（gbCode 第 7、sunshinePush 第 8——置末位不动既有位置，测试直构须对齐）
  const makeSvc = (prisma: any, sunshine?: any) =>
    new (AnnouncementService as any)(withLockTx(prisma), { summarize: async () => '摘要', looksLikePromptLeak: () => false }, undefined, undefined, undefined, undefined, undefined, sunshine);

  it('B：发布竞态（P2025）早退——不重放发布副作用（防双通知/补遗双计数/publicityEnd 补写）', async () => {
    const prisma = makePrisma();
    const prewin = { id: 'ann-race', title: '预成交公示', type: 'PRE_WIN_NOTICE', content: '正文', status: 'DRAFT', publishDate: new Date(), publicityEnd: null, metadata: {}, authorId: 'u1' };
    prisma.announcement.findUnique
      .mockResolvedValueOnce(prewin) // update() 开头取草稿
      .mockResolvedValueOnce({ ...prewin, status: 'PUBLISHED', publicityEnd: new Date() }); // 竞态重取（赢家已发布）
    prisma.announcement.update.mockRejectedValueOnce(Object.assign(new Error('record not found'), { code: 'P2025' }));
    const svc = makeSvc(prisma);

    const res = await svc.update('ann-race', { status: 'PUBLISHED' });

    expect(res.status).toBe('PUBLISHED');
    // 只有一次（竞争失败的那次）——fall-through 修复前这里会补写 publicityEnd 造成第二次 update
    expect(prisma.announcement.update).toHaveBeenCalledTimes(1);
  });

  it('C：create 落库前把无时区 scheduledPublishDate 归一为 +08:00（生产容器 UTC 不再晚 8 小时）', async () => {
    const prisma = makePrisma();
    prisma.announcement.create.mockImplementation(async (args: any) => ({ id: 'ann-c', status: 'DRAFT', ...args.data }));
    const svc = makeSvc(prisma);

    await svc.create({ title: '补遗公告', content: '正文', type: 'ADDENDUM', status: 'DRAFT', metadata: { scheduledPublishDate: '2026-10-29T17:00' } }, 'u1');

    expect(prisma.announcement.create.mock.calls[0][0].data.metadata.scheduledPublishDate).toBe('2026-10-29T17:00+08:00');
  });

  it('C：update 落库同样归一；已带偏移的值原样放行', async () => {
    const prisma = makePrisma();
    prisma.announcement.findUnique.mockResolvedValue({ id: 'ann-u', title: '补遗', type: 'ADDENDUM', content: 'x', status: 'DRAFT', publishDate: new Date(), metadata: {} });
    prisma.announcement.update.mockImplementation(async (args: any) => ({ id: 'ann-u', ...args.data }));
    const svc = makeSvc(prisma);

    await svc.update('ann-u', { status: 'DRAFT', metadata: { scheduledPublishDate: '2026-10-30T09:00' } });
    await svc.update('ann-u', { status: 'DRAFT', metadata: { scheduledPublishDate: '2026-10-30T09:00+08:00' } });

    expect(prisma.announcement.update.mock.calls[0][0].data.metadata.scheduledPublishDate).toBe('2026-10-30T09:00+08:00');
    expect(prisma.announcement.update.mock.calls[1][0].data.metadata.scheduledPublishDate).toBe('2026-10-30T09:00+08:00');
  });

  it('E：恢复过期定时草稿 → 剥除 scheduledPublishDate（不自动补发，拿回的是普通草稿）', async () => {
    const prisma = makePrisma();
    prisma.announcement.findUnique.mockResolvedValue({
      id: 'ann-e1', title: '补遗', type: 'ADDENDUM', status: 'HIDDEN',
      metadata: { recycle: { from: 'DRAFT', action: 'HIDDEN' }, scheduledPublishDate: '2020-01-01T00:00+08:00' },
    });
    prisma.announcement.update.mockImplementation(async (args: any) => ({ id: 'ann-e1', ...args.data }));
    const svc = makeSvc(prisma);

    const res = await svc.restore('ann-e1', {});

    expect(res.status).toBe('DRAFT');
    expect(prisma.announcement.update.mock.calls[0][0].data.metadata.scheduledPublishDate).toBeUndefined();
  });

  it('E：恢复未到期定时草稿 → 定时保留（隐藏只是暂停，恢复后按原时刻照常发布）', async () => {
    const prisma = makePrisma();
    prisma.announcement.findUnique.mockResolvedValue({
      id: 'ann-e2', title: '补遗', type: 'ADDENDUM', status: 'HIDDEN',
      metadata: { recycle: { from: 'DRAFT', action: 'HIDDEN' }, scheduledPublishDate: '2099-01-01T00:00+08:00' },
    });
    prisma.announcement.update.mockImplementation(async (args: any) => ({ id: 'ann-e2', ...args.data }));
    const svc = makeSvc(prisma);

    await svc.restore('ann-e2', {});

    expect(prisma.announcement.update.mock.calls[0][0].data.metadata.scheduledPublishDate).toBe('2099-01-01T00:00+08:00');
  });

  it('A：update 草稿转发布（定时发布/手动转发布/批量发布的共同路径）→ 触发阳光推送（与 create 同口径）', async () => {
    const prisma = makePrisma();
    const meta = { sunshinePublish: { enabled: true, interfaceCode: 'SCM0002', config: {} } };
    prisma.announcement.findUnique.mockResolvedValue({
      id: 'ann-a1', title: '采购公告', type: 'BID_NOTICE', content: '正文', status: 'DRAFT',
      publishDate: new Date(), metadata: meta, authorId: 'u1', relatedProjectCode: null,
    });
    prisma.announcement.update.mockImplementation(async (args: any) => ({ id: 'ann-a1', type: 'BID_NOTICE', status: 'PUBLISHED', content: '正文', metadata: meta, publishDate: new Date(), relatedProjectCode: null, ...args.data }));
    const sunshine = { onPublish: jest.fn().mockResolvedValue(undefined) };
    const svc = makeSvc(prisma, sunshine);

    await svc.update('ann-a1', { status: 'PUBLISHED', publishDate: new Date().toISOString() });

    expect(sunshine.onPublish).toHaveBeenCalledTimes(1);
    expect(sunshine.onPublish).toHaveBeenCalledWith(expect.objectContaining({ id: 'ann-a1', metadata: meta }));
  });

  it('A：竞态早退分支不重放阳光推送（赢家独推）', async () => {
    const prisma = makePrisma();
    prisma.announcement.findUnique
      .mockResolvedValueOnce({ id: 'ann-a2', title: '公告', type: 'POLICY', content: 'x', status: 'DRAFT', publishDate: new Date(), metadata: { sunshinePublish: { enabled: true } } })
      .mockResolvedValueOnce({ id: 'ann-a2', status: 'PUBLISHED', type: 'POLICY', metadata: { sunshinePublish: { enabled: true } } });
    prisma.announcement.update.mockRejectedValueOnce(Object.assign(new Error('record not found'), { code: 'P2025' }));
    const sunshine = { onPublish: jest.fn().mockResolvedValue(undefined) };
    const svc = makeSvc(prisma, sunshine);

    await svc.update('ann-a2', { status: 'PUBLISHED' });

    expect(sunshine.onPublish).not.toHaveBeenCalled();
  });
});

describe('AnnouncementService — getProjectParticipants 轮界收口（2026-10-30 新轮不带旧轮参与名单）', () => {
  const mkSvc = async (prisma: any) => {
    const { AnnouncementService: Svc } = await import('./announcement.service');
    return new (Svc as any)(prisma, {}, undefined, undefined) as any;
  };

  const mkPrisma = (opts: {
    currentRound?: number;
    roundStart?: Date | null;
    anns?: Array<{ id: string; createdAt: Date }>;
  }) => ({
    projectManagementItem: {
      findUnique: jest.fn().mockResolvedValue({ id: 'pmi-1', currentRound: opts.currentRound ?? 2 }),
    },
    projectManagementStage: {
      findFirst: jest.fn().mockResolvedValue({ createdAt: opts.roundStart ?? null }),
    },
    announcement: {
      findFirst: jest.fn().mockImplementation(({ where }: any) =>
        Promise.resolve(
          (opts.anns ?? []).filter((a) => !where.createdAt || a.createdAt >= where.createdAt.gte)
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null,
        ),
      ),
      // P1-2：getProjectParticipants 命中本轮公告后委托 getParticipants——补全其只读链 null 桩
      findUnique: jest.fn().mockResolvedValue({ id: 'ann-hit', type: 'BID_NOTICE', title: 'T', relatedProjectCode: 'SWHI-XX', companyId: null }),
    },
    bidProject: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue(null) },
    procurementProject: { findUnique: jest.fn().mockResolvedValue(null) },
    bidDocument: { findUnique: jest.fn().mockResolvedValue(null) },
    bidDocumentAccess: { findMany: jest.fn().mockResolvedValue([]) },
    bidSupplier: { findMany: jest.fn().mockResolvedValue([]) },
    supplierBidSubmission: { findMany: jest.fn().mockResolvedValue([]) },
    supplierBidIntent: { findMany: jest.fn().mockResolvedValue([]) },
  });

  it('流标重启后（轮 2）：旧轮采购公告在轮界之前 → 不命中，返回空名单', async () => {
    const roundStart = new Date('2026-10-30T06:00:00Z');
    const service = await mkSvc(mkPrisma({
      currentRound: 2,
      roundStart,
      anns: [{ id: 'ann-r1', createdAt: new Date('2026-10-20T02:00:00Z') }], // 仅旧轮公告
    }));
    const r = await service.getProjectParticipants('SWHI-XX');
    expect(r).toEqual({ announcementId: null, suppliers: [], stats: { total: 0, submitted: 0, intentConfirmed: 0 } });
  });

  it('本轮公告已发布（轮界之后）→ 命中本轮公告；单轮项目（无轮界）行为不变', async () => {
    const roundStart = new Date('2026-10-30T06:00:00Z');
    const base = {
      projectManagementItem: { findUnique: jest.fn() },
      projectManagementStage: { findFirst: jest.fn() },
      announcement: { findFirst: jest.fn() },
    };
    // getParticipants 内部查询最小 mock（命中即返回）
    const annDetail = { type: 'BID_NOTICE', relatedProjectCode: 'SWHI-XX' };
    const svcPrisma = {
      ...base,
      bidProject: { findFirst: jest.fn().mockResolvedValue({ id: 'p-r2', projectCode: 'SWHI-XX-R2', stage: 'DOWNLOAD', deadline: new Date() }), findUnique: jest.fn().mockResolvedValue({ id: 'p-r2', projectCode: 'SWHI-XX-R2', stage: 'DOWNLOAD', deadline: new Date() }) }, // P1-2：resolver 经 PMI(currentRound=2) 走 findFirst——两轨同值
      bidSupplier: { findMany: jest.fn().mockResolvedValue([]) },
      supplierBidSubmission: { findMany: jest.fn().mockResolvedValue([]) },
      supplierBidIntent: { findMany: jest.fn().mockResolvedValue([]) },
      bidDocument: { findUnique: jest.fn().mockResolvedValue(null) },
      bidDocumentAccess: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (cb: any) => cb(svcPrisma)),
      announcement: {
        findFirst: jest.fn()
          // 第一次调用：轮界公告查找（getProjectParticipants）
          .mockResolvedValueOnce({ id: 'ann-r2' })
          // getParticipants(ann.id) 首查：公告详情
          .mockResolvedValueOnce(annDetail),
        findUnique: jest.fn().mockResolvedValue(annDetail),
      },
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue({ id: 'pmi-1', currentRound: 2 }) },
      projectManagementStage: { findFirst: jest.fn().mockResolvedValue({ createdAt: roundStart }) },
    };
    const service = await mkSvc(svcPrisma);
    const r = await service.getProjectParticipants('SWHI-XX');
    expect(r.announcementId).toBe('ann-r2');
    // 轮界过滤条件确实下发（createdAt gte 轮界）
    const lookupArgs = svcPrisma.announcement.findFirst.mock.calls[0][0];
    expect(lookupArgs.where.createdAt).toEqual({ gte: roundStart });
  });
});

describe('AnnouncementService — syncBidProject 轮次收口（2026-10-30 新轮公告建新轮项目）', () => {
  const ann = {
    id: 'ann1', title: 'T', publishDate: new Date(), authorId: 'u1', relatedProjectCode: 'PM-1',
    metadata: { method: '邀请招标', openTime: '2099-01-01T10:00:00', deadline: '2099-01-05T17:00:00' },
  };

  const makeSvc = async (bidService: any, prismaOverrides: Record<string, any> = {}) => {
    const prisma: any = {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue({ id: 'pm-1', projectCode: 'PM-1', currentRound: 2 }) },
      bidProject: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue({}) },
      announcement: { update: jest.fn().mockResolvedValue({}) },
      // 重新发布重置（2026-12-02）：既有项目分支必经 resetSupplierRoundStateOnRepublish（默认不触发）
      bidDocument: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
      supplierBidIntent: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      bidSupplier: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
      ...prismaOverrides,
    };
    const { AnnouncementService: Svc } = await import('./announcement.service');
    const service: any = new (Svc as any)(prisma, {}, bidService, undefined);
    return { service, prisma };
  };

  it('PMI 第 2 轮无项目 → 建新轮项目并回填 round=2（不倒序命中旧轮 ABORTED 项目）', async () => {
    const bidService = {
      syncFromAnnouncement: jest.fn().mockResolvedValue({}),
      createFromAnnouncement: jest.fn().mockResolvedValue({ id: 'p-r2', projectCode: 'PM-1-R2', riskNote: '' }),
      ensureTenderAnalysis: jest.fn().mockResolvedValue(true),
    };
    const { service, prisma } = await makeSvc(bidService);
    await service.syncBidProject('ann1', { ...ann, type: 'BID_NOTICE' });
    // 解析只查当前轮
    expect(prisma.bidProject.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { projectManagementItemId: 'pm-1', round: 2 },
    }));
    // PMI 已命中 → 不按编码回退（基础码被旧轮项目持有，回退必命中终态项目）
    expect(prisma.bidProject.findUnique).not.toHaveBeenCalled();
    // 建新项目 + 回填关联与轮次
    expect(bidService.createFromAnnouncement).toHaveBeenCalledTimes(1);
    expect(prisma.bidProject.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'p-r2' },
      data: expect.objectContaining({ projectManagementItemId: 'pm-1', round: 2 }),
    }));
    expect(bidService.syncFromAnnouncement).not.toHaveBeenCalled();
  });

  it('当前轮已有项目 → 走关联既有分支（syncFromAnnouncement），不建新项目', async () => {
    const bidService = {
      syncFromAnnouncement: jest.fn().mockResolvedValue({}),
      createFromAnnouncement: jest.fn(),
      ensureTenderAnalysis: jest.fn().mockResolvedValue(true),
    };
    const { service } = await makeSvc(bidService, {
      bidProject: {
        findFirst: jest.fn().mockResolvedValue({ id: 'p-r2', projectCode: 'PM-1-R2', projectManagementItemId: 'pm-1' }),
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
      },
    });
    await service.syncBidProject('ann1', { ...ann, type: 'BID_NOTICE' });
    expect(bidService.syncFromAnnouncement).toHaveBeenCalledWith('p-r2', expect.anything(), expect.anything());
    expect(bidService.createFromAnnouncement).not.toHaveBeenCalled();
  });
});

describe('AnnouncementService — 流标公告发布联动流标（create/update 发布路径，2026-10-30 死代码修复）', () => {
  // 实录：failed_bid 联动此前只活在 syncBidProject 内，而两条发布路径仅 BID_NOTICE 调它——
  // 流标公告（FAILED_BID_NOTICE）发布永不联动，BidProject 停留活动态，reproc 撞
  // BID_NOT_ABORTED（SWHI-ZJ-2026102002 两条已发布流标公告、stage 仍 SUBMIT）。
  // 本组用例必须走 create/update 真实发布路径——直调 syncBidProject 测不出闸门漏调。
  const makePublishSvc = async (bidService: any, prismaOverrides: Record<string, any> = {}) => {
    const prisma: any = {
      announcement: {
        findMany: jest.fn().mockResolvedValue([]), // 待发定时草稿互斥闸（2026-11-24）查同键待发草稿：无
        create: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'ann-fb', publicityEnd: null, ...data })),
        findUnique: jest.fn().mockResolvedValue({
          id: 'ann-fb', type: 'FAILED_BID_NOTICE', status: 'DRAFT', title: '流标公告 — X',
          content: '<p>流标</p>', publishDate: null,
          // 公示起止必填（2026-11-13）——库中带齐，update 转发布不撞闸
          publicityEnd: new Date(Date.now() + 5 * 86400000),
          metadata: { category: 'failed_bid', announcementStart: '2026-11-13T10:00' }, relatedProjectCode: 'PM-1', authorId: 'author-1',
          companyId: null, companyName: null,
        }),
        update: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({
          id: 'ann-fb', type: 'FAILED_BID_NOTICE', title: '流标公告 — X', content: '<p>流标</p>',
          publishDate: new Date(), publicityEnd: new Date(Date.now() + 5 * 86400000),
          metadata: { category: 'failed_bid', announcementStart: '2026-11-13T10:00' },
          relatedProjectCode: 'PM-1', authorId: 'author-1', companyId: null, companyName: null,
          status: 'PUBLISHED', ...data,
        })),
      },
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue({ id: 'pm-1', projectCode: 'PM-1' }) },
      bidProject: {
        // by projectCode（GB 赋码闸）→ null 放行；by id（联动前终态复查）→ 活动态
        findUnique: jest.fn().mockImplementation(({ where }: any) =>
          Promise.resolve(where.id === 'bp-1' ? { id: 'bp-1', stage: 'SUBMIT' } : null)),
        findFirst: jest.fn().mockResolvedValue({ id: 'bp-1', projectCode: 'BID-1', projectManagementItemId: 'pm-1', gbProcureCode: '511000002026000001001' }), // P1-2：经 resolver 命中此行——补 GB 码免入无码分支（本组用例不测赋码闸）
        update: jest.fn().mockResolvedValue({}),
      },
      bidDocument: { findUnique: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
      ...prismaOverrides,
    };
    const announcementAi: any = { looksLikePromptLeak: () => false, summarize: jest.fn().mockResolvedValue('AI 摘要') };
    const { AnnouncementService: Svc } = await import('./announcement.service');
    const service: any = new (Svc as any)(withLockTx(prisma), announcementAi, bidService, undefined, undefined);
    return { service, prisma };
  };

  const bidServiceBase = () => ({
    syncFromAnnouncement: jest.fn().mockResolvedValue({}),
    abortBidProject: jest.fn().mockResolvedValue({}),
    createFromAnnouncement: jest.fn(),
    ensureTenderAnalysis: jest.fn(),
  });

  const failedBidDto: any = {
    title: '流标公告 — X', type: 'FAILED_BID_NOTICE', status: 'PUBLISHED', content: '<p>流标</p>',
    aiSummary: '流标摘要', relatedProjectCode: 'PM-1',
    // 公示起止必填（2026-11-13 裁定）——本组测流标联动，起止给齐免撞 PUBLICITY_PERIOD_REQUIRED
    metadata: { category: 'failed_bid', announcementStart: '2026-11-13T10:00' },
    publicityEnd: new Date(Date.now() + 5 * 86400000).toISOString(),
  };

  it('create：FAILED_BID_NOTICE 即时发布 → 联动置 ABORTED（不 syncFromAnnouncement / 不直建项目 / 不入队分析）', async () => {
    const bidService = bidServiceBase();
    const { service } = await makePublishSvc(bidService);
    await service.create(failedBidDto, 'author-1', {});
    await new Promise(r => setImmediate(r));
    expect(bidService.abortBidProject).toHaveBeenCalledWith('bp-1', 'author-1');
    expect(bidService.syncFromAnnouncement).not.toHaveBeenCalled();
    expect(bidService.createFromAnnouncement).not.toHaveBeenCalled();
    expect(bidService.ensureTenderAnalysis).not.toHaveBeenCalled();
  });

  it('update：FAILED_BID_NOTICE 草稿转发布 → 同样联动置 ABORTED', async () => {
    const bidService = bidServiceBase();
    const { service } = await makePublishSvc(bidService);
    await service.update('ann-fb', { status: 'PUBLISHED' } as any);
    await new Promise(r => setImmediate(r));
    expect(bidService.abortBidProject).toHaveBeenCalledWith('bp-1', 'author-1');
    expect(bidService.createFromAnnouncement).not.toHaveBeenCalled();
  });

  it('项目已终态（ABORTED）→ 幂等跳过不报错', async () => {
    const bidService = bidServiceBase();
    const { service } = await makePublishSvc(bidService, {
      bidProject: {
        findUnique: jest.fn().mockImplementation(({ where }: any) =>
          Promise.resolve(where.id === 'bp-1' ? { id: 'bp-1', stage: 'ABORTED' } : null)),
        findFirst: jest.fn().mockResolvedValue({ id: 'bp-1', projectCode: 'BID-1', projectManagementItemId: 'pm-1', gbProcureCode: '511000002026000001001' }), // P1-2：经 resolver 命中此行——补 GB 码免入无码分支（本组用例不测赋码闸）
        update: jest.fn().mockResolvedValue({}),
      },
    });
    await expect(service.create(failedBidDto, 'author-1', {})).resolves.toBeTruthy();
    await new Promise(r => setImmediate(r));
    expect(bidService.abortBidProject).not.toHaveBeenCalled();
  });

  it('未命中任何招标项目 → 不直建项目（流标公告发错对象仅告警）', async () => {
    const bidService = bidServiceBase();
    const { service } = await makePublishSvc(bidService, {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
      bidProject: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null), update: jest.fn() },
    });
    await service.create(failedBidDto, 'author-1', {});
    await new Promise(r => setImmediate(r));
    expect(bidService.abortBidProject).not.toHaveBeenCalled();
    expect(bidService.createFromAnnouncement).not.toHaveBeenCalled();
  });

  it('联动流标抛错（如已生成评标结果须书面理由）→ 发布不回滚，响应带流标专属警示', async () => {
    const bidService = bidServiceBase();
    bidService.abortBidProject = jest.fn().mockRejectedValue(
      Object.assign(new Error('本项目已生成官方评标结果，流标须填写书面理由'), { getStatus: () => 400 }),
    );
    const { service } = await makePublishSvc(bidService);
    const res = await service.create(failedBidDto, 'author-1', {});
    await new Promise(r => setImmediate(r));
    expect((res as any).projectSyncWarning).toContain('联动流标未完成');
    expect((res as any).projectSyncWarning).toContain('官方评标结果');
  });

  // ── 2026-11-30 报错直出用户检查清单 漏点 9：create 与 update 两条发布路径同款 ──
  it('联动流标失败原因是英文技术串 → 两条发布路径的流标警示里都不带原文，原文进日志', async () => {
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const raw = 'connect ECONNREFUSED 10.0.0.5:5432';
      const bidService = bidServiceBase();
      bidService.abortBidProject = jest.fn().mockRejectedValue(new Error(raw));
      const { service } = await makePublishSvc(bidService);
      const viaCreate = await service.create(failedBidDto, 'author-1', {});
      const viaUpdate = await service.update('ann-fb', { status: 'PUBLISHED' } as any);
      for (const res of [viaCreate, viaUpdate]) {
        const warning = (res as any).projectSyncWarning as string;
        expect(warning).toContain('流标公告已发布');
        expect(warning).toContain('请联系管理员');
        expect(warning).not.toMatch(/[A-Za-z]/);
        expect(warning).not.toContain('10.0.0.5');
      }
      expect(logged).toHaveBeenCalledWith(expect.stringContaining(raw));
    } finally { logged.mockRestore(); }
  });
});

describe('previewBidNoticeChecklist 类型闸（2026-10-30 流标公告误报实录）', () => {
  it('流标/中标公告不检（要素清单是采购公告的法定要素）；不带 type 的旧调用维持原检', async () => {
    const svc = new (AnnouncementService as any)({}, {});
    const failed = await svc.previewBidNoticeChecklist({ type: 'FAILED_BID_NOTICE', title: '', content: '', metadata: {} });
    expect(failed.warnings).toEqual([]);
    const win = await svc.previewBidNoticeChecklist({ type: 'WIN_BID_NOTICE', title: '', content: '', metadata: {} });
    expect(win.warnings).toEqual([]);
    const bid = await svc.previewBidNoticeChecklist({ type: 'BID_NOTICE', title: '', content: '', metadata: {} });
    expect(bid.warnings.length).toBeGreaterThan(0);
    const legacy = await svc.previewBidNoticeChecklist({ title: '', content: '', metadata: {} });
    expect(legacy.warnings.length).toBeGreaterThan(0);
  });
});

/**
 * 公示期限起止选择（2026-11-06 用户裁定）：流标/中标公告与采购公告同款——所选止点直供
 * publicityEnd（公开端显示窗口，期满标题壳）；未直供发布兜底顺延 3 日；止点须晚于发布时间。
 */
describe('AnnouncementService — 流标/中标公告公示期限直供与兜底（2026-11-06）', () => {
  const mkSvc = async () => {
    const prisma: any = {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) }, // P1-2：轮次收口 resolver 先查 PMI（null→回退编码直查）
      announcement: {
        // 回声 data.publicityEnd——真实库建行即持久化所选止点，auto-set 块据此跳过
        create: jest.fn().mockImplementation(async ({ data }: any) => ({
          id: 'a1', title: 'T', type: data.type, status: data.status,
          publishDate: data.publishDate ?? new Date(),
          publicityEnd: data.publicityEnd ?? null,
          metadata: {}, relatedProjectCode: data.relatedProjectCode ?? null, authorId: 'u1',
        })),
        findUnique: jest.fn(),
        update: jest.fn().mockImplementation(async (args: any) => ({ id: args.where.id, ...args.data })),
      },
      bidProject: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn() },
      bidEvaluationResult: { findFirst: jest.fn().mockResolvedValue(null), updateMany: jest.fn() },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
    };
    const { AnnouncementService: Svc } = await import('./announcement.service');
    const svc: any = Object.create(Svc.prototype);
    svc.prisma = prisma;
    withLockTx(prisma); // 建行加锁事务（2026-11-24）
    svc.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
    svc.announcementAi = { summarize: jest.fn().mockResolvedValue('摘要') };
    svc.notificationService = undefined;
    svc.syncBidProject = jest.fn().mockResolvedValue({});
    svc.linkWinBidCandidates = jest.fn().mockResolvedValue({});
    prisma.announcement.findUnique.mockImplementation(async () => prisma.announcement.create.mock.results[0]?.value);
    return { svc, prisma };
  };
  const dto = (type: string, extra: Record<string, unknown> = {}) => ({
    title: 'T', content: 'c', type, status: 'PUBLISHED',
    publishDate: new Date().toISOString(), ...extra,
  } as any);

  it('中标公告：直供止点随建行落库，不再自动顺延（update 未被调用改公示期）', async () => {
    const { svc, prisma } = await mkSvc();
    const chosen = new Date(Date.now() + 5 * 86400000);
    await svc.create(dto('WIN_BID_NOTICE', { publicityEnd: chosen.toISOString(), metadata: { announcementStart: '2026-11-13T10:00' } }), 'u1');
    const data = prisma.announcement.create.mock.calls[0][0].data;
    expect(data.publicityEnd?.getTime()).toBe(chosen.getTime());
    // 摘要后台补写（2026-11-13 异步化）也会调 update（data.aiSummary）——本用例只断言
    // 没有任何 update 写 publicityEnd（直供止点不被兜底顺延覆盖）
    const publicityWrites = prisma.announcement.update.mock.calls.filter(
      ([, args]: any[]) => args?.data && 'publicityEnd' in args.data,
    );
    expect(publicityWrites).toHaveLength(0);
  });

  it('流标公告：未直供发布 → 400 PUBLICITY_PERIOD_REQUIRED（2026-11-13 裁定推翻兜底顺延——必须填写起止）', async () => {
    const { svc, prisma } = await mkSvc();
    await expect(svc.create(dto('FAILED_BID_NOTICE'), 'u1'))
      .rejects.toMatchObject({ response: { code: 'PUBLICITY_PERIOD_REQUIRED' } });
    expect(prisma.announcement.create).not.toHaveBeenCalled();
  });

  it('止点不晚于发布时间 → 400 PUBLICITY_END_TOO_EARLY（发布即过期、内容永不展示）', async () => {
    const { svc } = await mkSvc();
    const past = new Date(Date.now() - 86400000).toISOString();
    await expect(svc.create(dto('WIN_BID_NOTICE', { publicityEnd: past, metadata: { announcementStart: '2026-11-13T10:00' } }), 'u1'))
      .rejects.toMatchObject({ response: { code: 'PUBLICITY_END_TOO_EARLY' } });
  });

  it('其余类型传 publicityEnd → 忽略（维持自动顺延，防误传改变既有闸门）', async () => {
    const { svc, prisma } = await mkSvc();
    const chosen = new Date(Date.now() + 9 * 86400000);
    await svc.create(dto('BID_NOTICE', { publicityEnd: chosen.toISOString(), metadata: { method: '公开招标' } }), 'u1');
    const data = prisma.announcement.create.mock.calls[0][0].data;
    expect(data.publicityEnd).toBeUndefined();
  });

  it('草稿转发布（update 路径）：流标公告无止点 → 400 PUBLICITY_PERIOD_REQUIRED（定时发布同闸，2026-11-13）', async () => {
    const { svc, prisma } = await mkSvc();
    prisma.announcement.findUnique.mockReset();
    prisma.announcement.findUnique
      .mockResolvedValueOnce({ id: 'a1', type: 'FAILED_BID_NOTICE', status: 'DRAFT', publishDate: new Date(), publicityEnd: null, metadata: {}, relatedProjectCode: null })
      .mockResolvedValue({ id: 'a1', type: 'FAILED_BID_NOTICE', status: 'PUBLISHED', publishDate: new Date(), publicityEnd: new Date(Date.now() + 3 * 86400000), metadata: {}, relatedProjectCode: null });
    await expect(svc.update('a1', { status: 'PUBLISHED' } as any))
      .rejects.toMatchObject({ response: { code: 'PUBLICITY_PERIOD_REQUIRED' } });
  });
});

describe('AnnouncementService — syncAddendum 开标时间联动（2026-11-06 用户裁定）', () => {
  const baseAnn = {
    id: 'add-1', title: '补遗公告X', relatedProjectCode: 'SWHI-TP-1',
    metadata: { openTimeChanged: '1', newOpenTime: '2026-11-20T10:00' },
  };
  const makeSvc = async (prismaOverrides: Record<string, any> = {}) => {
    const prisma: any = {
      announcement: {
        findUnique: jest.fn().mockResolvedValue(baseAnn),
        findFirst: jest.fn().mockResolvedValue({ id: 'bid-notice-1', metadata: { openTime: '2026-11-10T10:00', deadline: '2026-11-10T09:50' } }),
        update: jest.fn().mockResolvedValue({}),
      },
      bidProject: { findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue({ id: 'bp-1', projectCode: 'SWHI-TP-1', projectManagementItemId: 'pmi-1', openTime: new Date('2026-11-10T10:00'), deadline: new Date('2026-11-10T09:50'), stage: 'SUBMIT' }),
        update: jest.fn().mockResolvedValue({}),
      },
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue({}) },
      bidDocument: { findFirst: jest.fn().mockResolvedValue({ id: 'doc-1' }), update: jest.fn().mockResolvedValue({}) },
      bidDocumentAccess: { findMany: jest.fn().mockResolvedValue([{ supplierId: 'sup-1' }]) },
      bidSupplier: { findMany: jest.fn().mockResolvedValue([{ supplierId: 'sup-1' }]) },
      supplier: { findMany: jest.fn().mockResolvedValue([{ id: 'sup-1', userId: 'u-1' }]) },
      notification: { create: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      ...prismaOverrides,
    };
    const { AnnouncementService: Svc } = await import('./announcement.service');
    const service: any = new (Svc as any)(prisma, {}, undefined, undefined);
    return { service, prisma };
  };

  it('改变开标时间 → 项目 openTime/deadline（截标=开标前10分钟）与原采购公告展示值全改 + 审计留痕 + 计数/通知照常', async () => {
    const { service, prisma } = await makeSvc();
    const r = await service.syncAddendum('add-1', 'actor-1');
    expect(r.openTimeAdjusted).toBe(true);
    const projCall = prisma.bidProject.update.mock.calls[0][0];
    const open = projCall.data.openTime as Date;
    expect(projCall.where).toEqual({ id: 'bp-1' });
    expect(open.getTime()).toBe(new Date('2026-11-20T10:00').getTime());
    expect((projCall.data.deadline as Date).getTime()).toBe(open.getTime() - 10 * 60 * 1000);
    const annCall = prisma.announcement.update.mock.calls.find((c: any[]) => c[0].where?.id === 'bid-notice-1')[0];
    expect(annCall.data.metadata.openTime).toBe('2026-11-20T10:00');
    expect(new Date(annCall.data.metadata.deadline).getTime()).toBe(open.getTime() - 10 * 60 * 1000);
    // PMI 基本信息快照同步（详情「开标时间」数据源，中文格式与面板保存口径一致）
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'pmi-1' }, data: { bidOpeningTime: '2026年11月20日10:00' } }),
    );
    expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
    // 联动后不提前返回：①补遗计数与 ②供应商通知仍执行
    expect(prisma.bidDocument.update).toHaveBeenCalledWith(expect.objectContaining({ data: { addendumNo: { increment: 1 } } }));
    expect(prisma.notification.create).toHaveBeenCalled();
  });

  it('OPENING 阶段不再扰动 → 警示返回、不更新项目，但计数/通知照常（不提前返回）', async () => {
    const { service, prisma } = await makeSvc({
      bidProject: { findUnique: jest.fn().mockResolvedValue({ id: 'bp-1', projectCode: 'SWHI-TP-1', stage: 'OPENING' }), update: jest.fn() },
    });
    const r = await service.syncAddendum('add-1');
    expect(r.openTimeAdjusted).toBeUndefined();
    expect(r.openTimeSyncWarning).toContain('未随补遗调整');
    expect(prisma.bidProject.update).not.toHaveBeenCalled();
    expect(prisma.bidDocument.update).toHaveBeenCalled();
    expect(prisma.notification.create).toHaveBeenCalled();
  });

  it('时间非法 → 警示返回不更新', async () => {
    const { service, prisma } = await makeSvc({
      announcement: {
        findUnique: jest.fn().mockResolvedValue({ ...baseAnn, metadata: { openTimeChanged: '1', newOpenTime: 'not-a-date' } }),
        findFirst: jest.fn(), update: jest.fn(),
      },
    });
    const r = await service.syncAddendum('add-1');
    expect(r.openTimeSyncWarning).toContain('未调整');
    expect(prisma.bidProject.update).not.toHaveBeenCalled();
  });

  it('未选改变 → 原补遗链（计数/通知），不动项目时间', async () => {
    const { service, prisma } = await makeSvc({
      announcement: {
        findUnique: jest.fn().mockResolvedValue({ ...baseAnn, metadata: {} }),
        findFirst: jest.fn(), update: jest.fn(),
      },
    });
    const r = await service.syncAddendum('add-1');
    expect(r).toEqual({});
    expect(prisma.bidProject.update).not.toHaveBeenCalled();
    expect(prisma.bidDocument.update).toHaveBeenCalled();
  });

  it('参与闸（2026-11-10 用户裁定）：名册内供应商（受邀/已投递=真参与）→ 带【与您相关】+『您参与的』文案', async () => {
    const { service, prisma } = await makeSvc();
    await service.syncAddendum('add-1');
    expect(prisma.notification.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      userId: 'u-1',
      title: '【与您相关】补遗公告：补遗公告X',
      content: expect.stringContaining('您参与的'),
    }) });
  });

  it('参与闸：仅获取过文件未入名册（潜在投标人，招标投标法 23 条仍告知）→ 通知保留但不带标记、文案改『您获取过』', async () => {
    const { service, prisma } = await makeSvc({ bidSupplier: { findMany: jest.fn().mockResolvedValue([]) } });
    await service.syncAddendum('add-1');
    expect(prisma.notification.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      userId: 'u-1',
      title: '补遗公告：补遗公告X',
      content: expect.stringContaining('您获取过'),
    }) });
  });

  it('RESTRICTED 白名单并入受众（2026-11-10 稳健轮：单轨化后白名单收件人不丢通知）→ 白名单-only 供应商收到但不带标', async () => {
    const { service, prisma } = await makeSvc({
      announcement: {
        findUnique: jest.fn().mockResolvedValue({
          ...baseAnn,
          metadata: { ...baseAnn.metadata, visibility: 'RESTRICTED', restrictedSupplierIds: ['sup-w', 'sup-1'] },
        }),
        findFirst: jest.fn(), update: jest.fn(),
      },
      // 白名单查询（带 status: 'APPROVED'）与受众查询（无 status）按 where 形状分派
      supplier: { findMany: jest.fn(async (args: any) =>
        args?.where?.status === 'APPROVED'
          ? [{ id: 'sup-w' }, { id: 'sup-1' }] // 白名单（仅 APPROVED，与老通用轨同口径）
          : [{ id: 'sup-1', userId: 'u-1' }, { id: 'sup-w', userId: 'u-w' }]) },
    });
    await service.syncAddendum('add-1');
    const titles = prisma.notification.create.mock.calls.map((c: any[]) => c[0].data);
    // 名册内 sup-1：带标+『您参与的』；白名单-only sup-w：收到但无标（参与闸）
    expect(titles).toEqual(expect.arrayContaining([
      expect.objectContaining({ userId: 'u-1', title: '【与您相关】补遗公告：补遗公告X' }),
      expect.objectContaining({ userId: 'u-w', title: '补遗公告：补遗公告X' }),
    ]));
    expect(titles).toHaveLength(2);
  });
});

describe('AnnouncementService — notifySuppliersOnPublish 补遗单轨与定向标记（2026-11-10 用户裁定）', () => {
  const mk = async (overrides: Record<string, any> = {}) => {
    const prisma: any = {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) }, // P1-2：轮次收口 resolver 先查 PMI（null→回退编码直查）
      announcement: { findUnique: jest.fn().mockResolvedValue({ relatedProjectCode: 'SWHI-TP-1' }) },
      bidSupplier: { findMany: jest.fn().mockResolvedValue([{ supplier: { userId: 'u-1' } }]) },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 'u-1' }, { id: 'u-2' }]) },
      supplier: { findMany: jest.fn().mockResolvedValue([]) },
      notification: { create: jest.fn().mockResolvedValue({}) },
      ...overrides,
    };
    const { AnnouncementService: Svc } = await import('./announcement.service');
    const service: any = new (Svc as any)(prisma, {}, undefined, undefined);
    return { service, prisma };
  };

  it('ADDENDUM → 通用钩子零通知（补遗归 syncAddendum 专用轨——防同一条补遗同分钟双通知）', async () => {
    const { service, prisma } = await mk();
    await service.notifySuppliersOnPublish('ann-1', '补遗X', { __type: 'ADDENDUM' });
    expect(prisma.notification.create).not.toHaveBeenCalled();
    expect(prisma.user.findMany).not.toHaveBeenCalled(); // 未进入任何收件人解析
    // RESTRICTED 补遗同样跳过——白名单收件人由 syncAddendum 并入受众（稳健轮），通用轨再发即双发
    await service.notifySuppliersOnPublish('ann-1', '补遗X', { __type: 'ADDENDUM', visibility: 'RESTRICTED', restrictedSupplierIds: ['s1'] });
    expect(prisma.notification.create).not.toHaveBeenCalled();
    expect(prisma.supplier.findMany).not.toHaveBeenCalled();
  });

  it('项目内类（WIN_NOTICE）→ 名册定向 + 【与您相关】前缀', async () => {
    const { service, prisma } = await mk();
    await service.notifySuppliersOnPublish('ann-1', '成交公告X', { __type: 'WIN_NOTICE' });
    expect(prisma.bidSupplier.findMany).toHaveBeenCalled(); // 名册轨而非全量
    expect(prisma.notification.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      userId: 'u-1', type: 'ANNOUNCEMENT_PUBLISHED', title: '【与您相关】新成交公告：成交公告X',
    }) });
  });

  it('广播类（BID_NOTICE）→ 全量收件、无前缀（广播永不标）', async () => {
    const { service, prisma } = await mk();
    await service.notifySuppliersOnPublish('ann-1', '采购公告X', { __type: 'BID_NOTICE' });
    expect(prisma.user.findMany).toHaveBeenCalled();
    expect(prisma.notification.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      title: '新采购公告：采购公告X',
    }) });
  });
});

describe('AnnouncementService — 补遗项目闸 ADDENDUM_BID_STARTED（2026-11-06 用户裁定）', () => {
  const mk = async (stage: string | null, code?: string) => {
    const prisma: any = {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) }, // P1-2：轮次收口 resolver 先查 PMI（null→回退编码直查）
      bidProject: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue(stage ? { stage } : null) },
    };
    const { AnnouncementService: Svc } = await import('./announcement.service');
    const svc: any = new (Svc as any)(prisma, {}, undefined, undefined);
    return svc.assertAddendumProjectNotOpened(code ?? 'SWHI-TP-1');
  };

  it('OPENING/EVALUATING/ARCHIVED/ABORTED → 400 拒绝', async () => {
    for (const stage of ['OPENING', 'EVALUATING', 'ARCHIVED', 'ABORTED']) {
      await expect(mk(stage)).rejects.toMatchObject({ status: 400, response: { code: 'ADDENDUM_BID_STARTED' } });
    }
  });

  it('DOWNLOAD/SUBMIT/无项目/无编码 → 放行', async () => {
    await expect(mk('DOWNLOAD')).resolves.toBeUndefined();
    await expect(mk('SUBMIT')).resolves.toBeUndefined();
    await expect(mk(null)).resolves.toBeUndefined();
    await expect(mk('OPENING', undefined as any)).rejects.toBeTruthy(); // code 缺省值仍拦
    await expect(mk('OPENING', '')).resolves.toBeUndefined(); // 空编码不查不拦
  });
});

describe('AnnouncementService — getParticipants 合并意向集（2026-11-12 投标意向）', () => {
  let service: AnnouncementService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      announcement: { findUnique: jest.fn() },
      bidProject: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn() },
      procurementProject: { findUnique: jest.fn().mockResolvedValue(null) },
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
      bidSupplier: { findMany: jest.fn().mockResolvedValue([]) },
      supplierBidSubmission: { findMany: jest.fn().mockResolvedValue([]) },
      supplierBidIntent: { findMany: jest.fn().mockResolvedValue([]) },
      bidDocument: { findUnique: jest.fn().mockResolvedValue(null) },
      bidDocumentAccess: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnnouncementService,
        { provide: PrismaService, useValue: prisma },
        { provide: AnnouncementAiService, useValue: {} },
        { provide: SunshinePushService, useValue: { onPublish: jest.fn() } },
      ],
    }).compile();
    service = module.get(AnnouncementService);
  });

  it('意向-only 供应商补行且 stats.intentConfirmed 正确（2026-11-12）', async () => {
    // 公告命中 bidProject；无下载/名册/投递，仅一条意向 → 补行展示
    prisma.announcement.findUnique.mockResolvedValue({ type: 'BID_NOTICE', relatedProjectCode: 'C1' });
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'C1', stage: 'SUBMIT', deadline: new Date() });
    prisma.supplierBidIntent.findMany.mockResolvedValue([
      { supplierId: 's9', confirmedAt: new Date('2026-11-12T08:00:00Z'), supplier: { name: '意向供应商', tags: [] } },
    ]);

    const r = await service.getParticipants('ann1');
    expect(r.suppliers).toHaveLength(1);
    expect(r.suppliers[0]).toMatchObject({ supplierName: '意向供应商', intentConfirmedAt: expect.any(Date), submitted: false });
    expect(r.stats.intentConfirmed).toBe(1);
  });

  it('既有行命中意向 → 原行补 intentConfirmedAt 不重复建行；无意向行保持 null', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ type: 'BID_NOTICE', relatedProjectCode: 'C1' });
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'C1', stage: 'SUBMIT', deadline: new Date() });
    prisma.bidSupplier.findMany.mockResolvedValue([
      { supplierId: 'su1', supplierName: '名册供应商', lastDownloadAt: null, submitStatus: '未提交', supplier: { name: '名册供应商', tags: [] } },
      { supplierId: 'su2', supplierName: '无名册意向', lastDownloadAt: null, submitStatus: '未提交', supplier: { name: '无名册意向', tags: [] } },
    ]);
    const confirmedAt = new Date('2026-11-12T06:30:00Z');
    prisma.supplierBidIntent.findMany.mockResolvedValue([
      { supplierId: 'su1', confirmedAt, supplier: { name: '名册供应商', tags: [] } },
    ]);

    const r = await service.getParticipants('ann1');
    expect(r.suppliers).toHaveLength(2); // su1 命中原行、su2 无意向——均不因意向集增行
    const su1 = r.suppliers.find((s: any) => s.supplierName === '名册供应商')!
    const su2 = r.suppliers.find((s: any) => s.supplierName === '无名册意向')!
    expect(su1.intentConfirmedAt).toEqual(confirmedAt);
    expect(su2.intentConfirmedAt).toBeNull();
    expect(r.stats.intentConfirmed).toBe(1);
    expect(r.stats.total).toBe(2);
  });

  it('无关联项目 → 不查意向、stats.intentConfirmed 为 0', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ type: 'BID_NOTICE', relatedProjectCode: 'NOPE' });
    prisma.bidProject.findUnique.mockResolvedValue(null);

    const r = await service.getParticipants('ann1');
    expect(prisma.supplierBidIntent.findMany).not.toHaveBeenCalled();
    expect(r.stats.intentConfirmed).toBe(0);
  });
});

describe('终止项目发布闸（2026-11-16 用户裁定：终止后未发布公告直接进回收站）', () => {
  const mkTermSvc = async (pmiBy: { code?: any; id?: any; bp?: any }) => {
    const prisma: any = {
      announcement: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'ann-t1', status: 'DRAFT', type: 'BID_NOTICE', title: '终止项目公告',
          relatedProjectCode: 'SWHI-JJ-9', metadata: { foo: 1 },
        }),
        update: jest.fn().mockResolvedValue({}),
        create: jest.fn().mockResolvedValue({}),
      },
      announcementHistory: { create: jest.fn().mockResolvedValue({}) },
      // 判定链：先按 projectCode 直查 PMI，miss 后经 BidProject.projectCode→projectManagementItemId 桥接
      projectManagementItem: {
        findUnique: jest.fn().mockImplementation(async (a: any) => (a.where.projectCode ? pmiBy.code : pmiBy.id)),
      },
      bidProject: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue(pmiBy.bp ?? null) },
    };
    const { AnnouncementService: Svc } = await import('./announcement.service');
    const svc: any = Object.create(Svc.prototype);
    svc.prisma = prisma;
    withLockTx(prisma); // 建行加锁事务（2026-11-24）
    svc.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
    return { svc, prisma };
  };

  it('update 转发布且 PMI 已终止（经 BidProject 桥接）→ 不发布、公告移入回收站 + HIDE 留痕、409 TERMINATED_PROJECT', async () => {
    const { svc, prisma } = await mkTermSvc({
      code: null,
      bp: { projectManagementItemId: 'pmi-9' },
      id: { status: 'TERMINATED' },
    });
    await expect(svc.update('ann-t1', { status: 'PUBLISHED' } as any)).rejects.toMatchObject({
      response: { code: 'TERMINATED_PROJECT' },
    });
    // 回收站语义：HIDDEN + recycle 快照（by=系统）+ 其余 metadata 键保留 + HIDE 历史
    expect(prisma.announcement.update).toHaveBeenCalledWith({
      where: { id: 'ann-t1' },
      data: expect.objectContaining({ status: 'HIDDEN' }),
    });
    const data = prisma.announcement.update.mock.calls[0][0].data;
    expect(data.metadata.recycle).toMatchObject({ from: 'DRAFT', action: 'HIDDEN' });
    expect(data.metadata.foo).toBe(1);
    expect(prisma.announcementHistory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ announcementId: 'ann-t1', action: 'HIDE', status: 'HIDDEN' }),
    });
  });

  it('PMI 编号直配终止（relatedProjectCode 即业务编号）→ 同口径拦截', async () => {
    const { svc, prisma } = await mkTermSvc({ code: { status: 'TERMINATED' } });
    await expect(svc.update('ann-t1', { status: 'PUBLISHED' } as any)).rejects.toMatchObject({
      response: { code: 'TERMINATED_PROJECT' },
    });
    expect(prisma.announcement.update).toHaveBeenCalled();
  });

  it('PMI 未终止（ACTIVE）→ 闸放行不拦截（后续流程照常）', async () => {
    const { svc, prisma } = await mkTermSvc({ code: null, bp: { projectManagementItemId: 'pmi-9' }, id: { status: 'ACTIVE' } });
    // 放行后 update 继续走后续分支——本用例只验「不抛 TERMINATED_PROJECT」（其余错误与闸无关）
    await svc.update('ann-t1', { status: 'PUBLISHED' } as any).catch((e: any) => {
      expect(e?.response?.code).not.toBe('TERMINATED_PROJECT');
    });
    expect(prisma.announcement.update.mock.calls[0]?.[0]?.data?.status).not.toBe('HIDDEN');
  });

  it('create 即时发布 + 关联项目已终止 → 建行前 409 拒绝、不留孤儿公告', async () => {
    const { svc, prisma } = await mkTermSvc({ code: { status: 'TERMINATED' } });
    await expect(svc.create({
      title: 'T', type: 'POLICY', status: 'PUBLISHED', content: 'c', relatedProjectCode: 'SWHI-JJ-9',
    } as any, 'u1')).rejects.toMatchObject({ response: { code: 'TERMINATED_PROJECT' } });
    expect(prisma.announcement.create).not.toHaveBeenCalled();
  });
});

describe('AnnouncementService — 待发定时草稿互斥（2026-11-24 用户裁定：默认拒绝，经办人确认后替换）', () => {
  const FUTURE = '2099-01-01T09:00';
  const CODE = 'XCZY-XB-2026112302';
  let service: AnnouncementService;
  let prisma: any;
  let tx: any;

  /** 同键待发定时草稿行（生产实录形态：04 向导两次「确认发布」各建一条） */
  const pendingDraft = (id: string, extra: Record<string, any> = {}) => ({
    id, title: `询比采购公告 — ${id}`, type: 'BID_NOTICE', status: 'DRAFT', relatedProjectCode: CODE,
    metadata: { scheduledPublishDate: FUTURE }, ...extra,
  });
  /** 04 向导「按公示期限（起）发布」的建行载荷 */
  const scheduledDto = (extra: Record<string, any> = {}) => ({
    title: '询比采购公告 — 清洗服务项目', content: '<p>c</p>', type: 'BID_NOTICE', status: 'DRAFT',
    relatedProjectCode: CODE, metadata: { scheduledPublishDate: FUTURE, announcementStart: FUTURE }, ...extra,
  });
  /** 03 步正式盖章版指针：att-official → obj/official.docx */
  const stubOfficialPointer = () => {
    prisma.projectManagementItem.findUnique.mockResolvedValue({ id: 'pmi-1', currentRound: 1, status: 'ACTIVE' });
    prisma.projectManagementStage.findFirst.mockResolvedValue({ officialTenderAttachmentId: 'att-official' });
    prisma.attachment.findUnique.mockResolvedValue({ objectKey: 'obj/official.docx' });
  };

  beforeEach(async () => {
    // 事务内重查（替换落库前的二次互斥检查）默认回「无新增待发」；单个用例可覆写以模拟重复提交
    // 事务客户端上的查询/建行/写入默认转发到主桩（既有用例靠给主桩设值摆库中数据）；单个用例可覆写
    // 以模拟事务内重查、记录调用顺序。加锁与项目行查询走 projectManagementItem/bidProject/$queryRaw。
    tx = {
      announcement: {
        findUnique: jest.fn(),
        findMany: jest.fn((...args: any[]) => prisma.announcement.findMany(...args)),
        create: jest.fn((...args: any[]) => prisma.announcement.create(...args)),
        update: jest.fn((...args: any[]) => prisma.announcement.update(...args)),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
      bidProject: { findUnique: jest.fn().mockResolvedValue(null) },
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    prisma = {
      announcement: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]), create: jest.fn(), update: jest.fn() },
      announcementHistory: { create: jest.fn().mockResolvedValue({}) },
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
      projectManagementStage: { findFirst: jest.fn() },
      attachment: { findUnique: jest.fn() },
      bidProject: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue(null) },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      notification: { create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnnouncementService,
        { provide: PrismaService, useValue: prisma },
        // 桩照真实服务给全：直供摘要的保存会先过提示词泄漏识别 looksLikePromptLeak
        { provide: AnnouncementAiService, useValue: { summarize: jest.fn().mockResolvedValue(null), looksLikePromptLeak: jest.fn().mockReturnValue(false) } },
        { provide: SunshinePushService, useValue: { onPublish: jest.fn() } },
      ],
    }).compile();
    service = module.get(AnnouncementService);
  });

  it('create 定时草稿：同项目同类型已有待发草稿且未确认替换 → 409 SCHEDULED_ANNOUNCEMENT_EXISTS，零建行', async () => {
    prisma.announcement.findMany.mockResolvedValue([pendingDraft('a-old')]);
    await expect(service.create(scheduledDto(), 'u1', {})).rejects.toMatchObject({
      response: { code: 'SCHEDULED_ANNOUNCEMENT_EXISTS', items: [expect.objectContaining({ id: 'a-old' })] },
    });
    // 互斥闸在加锁事务内判定：事务会开，但不得有任何写入
    expect(tx.announcement.create).not.toHaveBeenCalled();
    expect(tx.announcement.updateMany).not.toHaveBeenCalled();
  });

  it('create 定时草稿：经办人确认替换 → 旧草稿入回收站并拆定时，新草稿建成且响应带被替换清单', async () => {
    prisma.announcement.findMany.mockResolvedValue([pendingDraft('a-old')]);
    tx.announcement.findUnique.mockResolvedValue(pendingDraft('a-old'));
    tx.announcement.create.mockImplementation(async ({ data }: any) => ({ id: 'a-new', attachments: [], ...data }));
    const res: any = await service.create(scheduledDto({ supersedePendingScheduledIds: ['a-old'] }), 'u1', {});
    expect(res.id).toBe('a-new');
    expect(res.status).toBe('DRAFT');
    expect(res.supersededPendingScheduledIds).toEqual(['a-old']);
    expect(tx.announcement.updateMany).toHaveBeenCalledTimes(1);
    const arg = tx.announcement.updateMany.mock.calls[0][0];
    // 带状态条件：只把仍是待发草稿的行移入回收站（复核之后被发布的不动）
    expect(arg.where).toEqual({ id: 'a-old', status: 'DRAFT' });
    expect(arg.data.status).toBe('HIDDEN');
    expect(arg.data.metadata.recycle).toMatchObject({ from: 'DRAFT', action: 'HIDDEN', supersededBy: 'a-new' });
    // 拆定时：回收站恢复后不得重新变成待发草稿
    expect(arg.data.metadata.scheduledPublishDate).toBeUndefined();
    expect(prisma.announcementHistory.create).toHaveBeenCalledWith({ data: expect.objectContaining({ announcementId: 'a-old', action: 'HIDE' }) });
  });

  it('create：确认清单未覆盖全部待发草稿 → 整体 409、零写入（不做部分替换）', async () => {
    prisma.announcement.findMany.mockResolvedValue([pendingDraft('a-old'), pendingDraft('b-old')]);
    await expect(service.create(scheduledDto({ supersedePendingScheduledIds: ['a-old'] }), 'u1', {})).rejects.toMatchObject({
      response: { code: 'SCHEDULED_ANNOUNCEMENT_EXISTS' },
    });
    expect(tx.announcement.create).not.toHaveBeenCalled();
    expect(tx.announcement.updateMany).not.toHaveBeenCalled();
  });

  it('create：确认替换时旧草稿已到点发布 → 409 且不建行（不得在已发布公告之上再发一条）', async () => {
    prisma.announcement.findMany.mockResolvedValue([pendingDraft('a-old')]);
    tx.announcement.findUnique.mockResolvedValue(pendingDraft('a-old', { status: 'PUBLISHED' }));
    await expect(service.create(scheduledDto({ supersedePendingScheduledIds: ['a-old'] }), 'u1', {})).rejects.toMatchObject({
      response: { code: 'SUPERSEDE_TARGET_CHANGED' },
    });
    expect(tx.announcement.create).not.toHaveBeenCalled();
    expect(tx.announcement.updateMany).not.toHaveBeenCalled();
  });

  it('create：确认替换时旧草稿已被他人隐藏 → 视为已处理，照常建成', async () => {
    prisma.announcement.findMany.mockResolvedValue([pendingDraft('a-old')]);
    tx.announcement.findUnique.mockResolvedValue(pendingDraft('a-old', { status: 'HIDDEN' }));
    tx.announcement.create.mockImplementation(async ({ data }: any) => ({ id: 'a-new', attachments: [], ...data }));
    const res: any = await service.create(scheduledDto({ supersedePendingScheduledIds: ['a-old'] }), 'u1', {});
    expect(res.id).toBe('a-new');
    expect(tx.announcement.updateMany).not.toHaveBeenCalled();
    expect(res.supersededPendingScheduledIds).toBeUndefined();
  });

  // 各自的破坏点：类型不入键→①误拦；项目编号不入键→②误拦；待发判定只看定时键不看状态→③④⑤误拦；变更/补遗不带轮次→⑥误拦
  it.each<[string, Record<string, any>, Record<string, any>]>([
    ['同项目不同类型', pendingDraft('o1', { type: 'FAILED_BID_NOTICE' }), { type: 'BID_NOTICE', metadata: { changeRound: undefined } }],
    ['不同项目同类型', pendingDraft('o2', { relatedProjectCode: 'OTHER-XB-1' }), { type: 'BID_NOTICE', metadata: { changeRound: undefined } }],
    ['对方是普通草稿（无定时）', pendingDraft('o3', { metadata: {} }), { type: 'BID_NOTICE', metadata: { changeRound: undefined } }],
    ['对方已隐藏（暂停中）', pendingDraft('o4', { status: 'HIDDEN' }), { type: 'BID_NOTICE', metadata: { changeRound: undefined } }],
    ['对方已发布（残留定时键）', pendingDraft('o5', { status: 'PUBLISHED' }), { type: 'BID_NOTICE', metadata: { changeRound: undefined } }],
    ['同项目变更公告不同轮次', pendingDraft('o6', { type: 'CHANGE_NOTICE', metadata: { scheduledPublishDate: FUTURE, changeRound: '1' } }), { type: 'CHANGE_NOTICE', metadata: { changeRound: '2' } }],
  ])('create：不构成互斥的情形照常建成 — %s', async (_label, row, patch) => {
    prisma.announcement.findMany.mockResolvedValue([row]);
    prisma.announcement.create.mockResolvedValue({ id: 'created', attachments: [] });
    const dto: any = scheduledDto({ type: patch.type, metadata: { scheduledPublishDate: FUTURE, announcementStart: FUTURE, ...patch.metadata } });
    await expect(service.create(dto, 'u1', {})).resolves.toMatchObject({ id: 'created' });
    expect(prisma.announcement.create).toHaveBeenCalledTimes(1);
  });

  it('create 即时发布：同项目同类型有待发定时草稿 → 409（否则现在发一条、到点再发一条）', async () => {
    prisma.announcement.findMany.mockResolvedValue([pendingDraft('a-old')]);
    await expect(service.create(scheduledDto({ status: 'PUBLISHED' }), 'u1', {})).rejects.toMatchObject({
      response: { code: 'SCHEDULED_ANNOUNCEMENT_EXISTS' },
    });
    expect(prisma.announcement.create).not.toHaveBeenCalled();
  });

  it('create 即时发布：经办人确认替换 → 旧草稿入回收站后发布', async () => {
    prisma.announcement.findMany.mockResolvedValue([pendingDraft('a-old')]);
    tx.announcement.findUnique.mockResolvedValue(pendingDraft('a-old'));
    tx.announcement.create.mockImplementation(async ({ data }: any) => ({ id: 'a-new', attachments: [], bidDocument: null, ...data }));
    // 即时发布路径的响应取自 get()（整行随附件返回）——桩照真实行结构给全
    prisma.announcement.findUnique.mockImplementation(async ({ where }: any) => ({ id: where.id, title: 't', type: 'BID_NOTICE', status: 'PUBLISHED', relatedProjectCode: CODE, metadata: {}, attachments: [], bidDocument: null }));
    await expect(service.create(scheduledDto({ status: 'PUBLISHED', supersedePendingScheduledIds: ['a-old'] }), 'u1', {})).resolves.toMatchObject({ id: 'a-new', status: 'PUBLISHED' });
    expect(tx.announcement.create.mock.calls[0][0].data.status).toBe('PUBLISHED');
    expect(tx.announcement.updateMany.mock.calls[0][0]).toMatchObject({ where: { id: 'a-old', status: 'DRAFT' }, data: { status: 'HIDDEN' } });
  });

  it('create 定时草稿：引用的采购文件与 03 正式盖章版不一致 → 当场 400 OFFICIAL_TENDER_MISMATCH，零建行', async () => {
    stubOfficialPointer();
    await expect(service.create(scheduledDto({ metadata: { scheduledPublishDate: FUTURE, selectedTenderObjectKey: 'obj/stale.docx' } }), 'u1', {})).rejects.toMatchObject({
      response: { code: 'OFFICIAL_TENDER_MISMATCH' },
    });
    expect(prisma.announcement.create).not.toHaveBeenCalled();
  });

  it('create 定时草稿：引用与 03 正式盖章版一致 → 照常建成', async () => {
    stubOfficialPointer();
    prisma.announcement.create.mockResolvedValue({ id: 'created', attachments: [] });
    await expect(service.create(scheduledDto({ metadata: { scheduledPublishDate: FUTURE, selectedTenderObjectKey: 'obj/official.docx' } }), 'u1', {})).resolves.toMatchObject({ id: 'created' });
  });

  it('update 转发布：同项目同类型另有待发定时草稿 → 409（手工发布/批量发布不得绕过）', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'x', title: 't', type: 'BID_NOTICE', status: 'DRAFT', relatedProjectCode: CODE, metadata: {} });
    prisma.announcement.findMany.mockResolvedValue([pendingDraft('a-old')]);
    await expect(service.update('x', { status: 'PUBLISHED' })).rejects.toMatchObject({ response: { code: 'SCHEDULED_ANNOUNCEMENT_EXISTS' } });
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });

  it('update 把普通草稿存成定时发布：同键已有待发草稿 → 409', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'x', title: 't', type: 'BID_NOTICE', status: 'DRAFT', relatedProjectCode: CODE, metadata: {} });
    prisma.announcement.findMany.mockResolvedValue([pendingDraft('a-old')]);
    await expect(service.update('x', { metadata: { scheduledPublishDate: FUTURE } })).rejects.toMatchObject({ response: { code: 'SCHEDULED_ANNOUNCEMENT_EXISTS' } });
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });

  it('update 待发草稿调整定时时间 → 不新增待发条数，不查互斥、照常保存', async () => {
    prisma.announcement.findUnique.mockResolvedValue(pendingDraft('x'));
    prisma.announcement.update.mockResolvedValue({ id: 'x', status: 'DRAFT', type: 'BID_NOTICE' });
    await expect(service.update('x', { metadata: { scheduledPublishDate: '2099-02-01T09:00' } })).resolves.toMatchObject({ id: 'x' });
    expect(prisma.announcement.findMany).not.toHaveBeenCalled();
  });

  it('update 待发草稿转发布：查互斥时排除自身（否则自己把自己挡住）', async () => {
    prisma.announcement.findUnique.mockResolvedValue(pendingDraft('x'));
    prisma.announcement.findMany.mockResolvedValue([]);
    prisma.announcement.update.mockResolvedValue({ id: 'x', status: 'PUBLISHED', type: 'BID_NOTICE' });
    await expect(service.update('x', { status: 'PUBLISHED' })).resolves.toMatchObject({ id: 'x' });
    expect(prisma.announcement.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: 'DRAFT', type: 'BID_NOTICE', relatedProjectCode: CODE, id: { not: 'x' } },
    }));
  });

  it.each<[string, Record<string, any>]>([
    ['只改标题', { title: '改个错别字' }],
    ['只重新生成摘要', { aiSummary: '新摘要' }],
    ['只改正文', { content: '<p>改正文</p>' }],
  ])('update 只改待发草稿的无关字段（%s）→ 不触发互斥闸：同键另有待发也放行、不查库', async (_label, dto) => {
    // 破坏点：互斥闸挂在「保存后恰好是待发草稿」上而非「本次保存改变了定时状态」上——
    // 存量两条待发时，经办人连改其中一条的错别字/重新生成摘要都会被 409，反而妨碍处理
    prisma.announcement.findUnique.mockResolvedValue(pendingDraft('x'));
    prisma.announcement.findMany.mockResolvedValue([pendingDraft('a-old')]);
    prisma.announcement.update.mockResolvedValue({ id: 'x', status: 'DRAFT', type: 'BID_NOTICE' });
    await expect(service.update('x', dto)).resolves.toMatchObject({ id: 'x' });
    expect(prisma.announcement.findMany).not.toHaveBeenCalled();
  });

  it('update 存定时草稿：引用的采购文件与 03 正式盖章版不一致 → 当场 400', async () => {
    stubOfficialPointer();
    prisma.announcement.findUnique.mockResolvedValue({ id: 'x', title: 't', type: 'BID_NOTICE', status: 'DRAFT', relatedProjectCode: CODE, metadata: {} });
    await expect(service.update('x', { metadata: { scheduledPublishDate: FUTURE, selectedTenderObjectKey: 'obj/stale.docx' } })).rejects.toMatchObject({
      response: { code: 'OFFICIAL_TENDER_MISMATCH' },
    });
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });

  // ── 审查修复（2026-11-24）：回收站中的公告不得被发布 ──
  // 破坏点：update 只拦「已发布→草稿」，不拦「回收站→发布」——定时任务按整分钟开头的快照逐条发布，
  // 循环到某条时它可能刚被经办人隐藏或被「替换」移入回收站，不拦就把已隐藏的草稿发出去（生产事故同形）
  it.each(['HIDDEN', 'OFFLINE'])('update：%s 状态转发布 → 409 ANNOUNCEMENT_IN_RECYCLE，零写入', async (status) => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'h', title: 't', type: 'POLICY', status, relatedProjectCode: null, metadata: {} });
    await expect(service.update('h', { status: 'PUBLISHED' })).rejects.toMatchObject({ response: { code: 'ANNOUNCEMENT_IN_RECYCLE' } });
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });

  // ── 审查修复（2026-11-24）：update 互斥闸只管「新进入待发」或「互斥关系变了」的保存 ──
  // 破坏点：闸挂在「保存后恰好是待发草稿」上——编辑页载荷恒带 metadata 与原定时键，于是库里存量两条
  // 待发时，两条都改不了也取消不了定时，经办人只剩「隐藏」一条路（而提示语还说可以「修改」）
  it.each<[string, Record<string, any>]>([
    ['编辑页保存（载荷恒带原定时键）', { title: '改个错别字', status: 'DRAFT', metadata: { scheduledPublishDate: FUTURE } }],
    ['取消定时发布（切回立即发布的存稿）', { title: 't', status: 'DRAFT', metadata: {} }],
  ])('update：已是待发的草稿做不改变互斥关系的保存（%s）→ 同键另有待发也放行', async (_label, dto) => {
    prisma.announcement.findUnique.mockResolvedValue(pendingDraft('x'));
    prisma.announcement.findMany.mockResolvedValue([pendingDraft('a-old')]);
    prisma.announcement.update.mockResolvedValue({ id: 'x', status: 'DRAFT', type: 'BID_NOTICE' });
    await expect(service.update('x', dto)).resolves.toMatchObject({ id: 'x' });
  });

  it('update：待发草稿改挂到另一个已有待发草稿的项目 → 409（互斥关系变了）', async () => {
    prisma.announcement.findUnique.mockResolvedValue(pendingDraft('x'));
    prisma.announcement.findMany.mockResolvedValue([pendingDraft('o-old', { relatedProjectCode: 'OTHER-XB-1' })]);
    await expect(service.update('x', { relatedProjectCode: 'OTHER-XB-1', metadata: { scheduledPublishDate: FUTURE } })).rejects.toMatchObject({
      response: { code: 'SCHEDULED_ANNOUNCEMENT_EXISTS' },
    });
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });

  it('update：已是待发的草稿经编辑页保存时不跑盖章版预检（否则 03 指针事后变更的存量草稿连标题都改不了）', async () => {
    stubOfficialPointer(); // 指针=obj/official.docx，与草稿引用不一致
    prisma.announcement.findUnique.mockResolvedValue(pendingDraft('x', { metadata: { scheduledPublishDate: FUTURE, selectedTenderObjectKey: 'obj/stale.docx' } }));
    prisma.announcement.findMany.mockResolvedValue([]);
    prisma.announcement.update.mockResolvedValue({ id: 'x', status: 'DRAFT', type: 'BID_NOTICE' });
    await expect(service.update('x', { title: '改标题', metadata: { scheduledPublishDate: FUTURE, selectedTenderObjectKey: 'obj/stale.docx' } })).resolves.toMatchObject({ id: 'x' });
  });

  it('update：待发草稿把引用文件改成与 03 正式盖章版不一致 → 当场 400', async () => {
    stubOfficialPointer();
    prisma.announcement.findUnique.mockResolvedValue(pendingDraft('x', { metadata: { scheduledPublishDate: FUTURE, selectedTenderObjectKey: 'obj/official.docx' } }));
    prisma.announcement.findMany.mockResolvedValue([]);
    await expect(service.update('x', { metadata: { scheduledPublishDate: FUTURE, selectedTenderObjectKey: 'obj/another.docx' } })).rejects.toMatchObject({
      response: { code: 'OFFICIAL_TENDER_MISMATCH' },
    });
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });

  // ── 审查修复（2026-11-24）：替换与查重不得越过公司隔离 ──
  // 破坏点：待发草稿查询与替换落库只按项目编号+类型，不带公司条件，且 create 不过 assertAnnouncementScope——
  // 他公司经办人携他公司草稿 id 即可把它移入回收站；查重 pending 与 409 提示会泄露他公司未发布公告的标题
  const scopeA = { companyIds: ['co-A'] } as any;
  const foreignTitle = '他公司未发布的采购公告标题ZZ';

  it('create：同键待发草稿属于他公司 → 携其 id 确认替换也 409、零写入，提示不具名他公司草稿', async () => {
    prisma.announcement.findMany.mockResolvedValue([pendingDraft('b-old', { companyId: 'co-B', title: foreignTitle })]);
    const p = service.create(scheduledDto({ supersedePendingScheduledIds: ['b-old'] }), 'u1', {}, scopeA);
    const err = await p.catch((e) => e);
    expect(err?.response?.code).toBe('SCHEDULED_ANNOUNCEMENT_EXISTS');
    expect(err.response.error).not.toContain(foreignTitle);
    expect(err.response.items ?? []).toEqual([]);
    expect(tx.announcement.create).not.toHaveBeenCalled();
    expect(tx.announcement.updateMany).not.toHaveBeenCalled();
    expect(prisma.announcement.create).not.toHaveBeenCalled();
  });

  it('create：本公司待发草稿经确认照常替换（公司范围不误拦自己公司的）', async () => {
    prisma.announcement.findMany.mockResolvedValue([pendingDraft('a-old', { companyId: 'co-A' })]);
    tx.announcement.findUnique.mockResolvedValue(pendingDraft('a-old', { companyId: 'co-A' }));
    tx.announcement.create.mockImplementation(async ({ data }: any) => ({ id: 'a-new', attachments: [], ...data }));
    const res: any = await service.create(scheduledDto({ supersedePendingScheduledIds: ['a-old'] }), 'u1', {}, scopeA);
    expect(res.supersededPendingScheduledIds).toEqual(['a-old']);
    expect(tx.announcement.updateMany.mock.calls[0][0].where).toEqual({ id: 'a-old', status: 'DRAFT' });
  });

  it('create：确认替换落库时旧草稿已不再是待发草稿（复核之后被发布）→ 整体 409 SUPERSEDE_TARGET_CHANGED', async () => {
    prisma.announcement.findMany.mockResolvedValue([pendingDraft('a-old')]);
    tx.announcement.findUnique.mockResolvedValue(pendingDraft('a-old'));
    tx.announcement.create.mockImplementation(async ({ data }: any) => ({ id: 'a-new', attachments: [], ...data }));
    tx.announcement.updateMany.mockResolvedValue({ count: 0 }); // 带状态条件的更新未命中
    await expect(service.create(scheduledDto({ supersedePendingScheduledIds: ['a-old'] }), 'u1', {})).rejects.toMatchObject({
      response: { code: 'SUPERSEDE_TARGET_CHANGED' },
    });
  });

  it('checkDuplicate：pending 受公司筛选收窄，不泄露他公司待发草稿', async () => {
    prisma.announcement.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([pendingDraft('a1', { companyId: 'co-A' }), pendingDraft('b1', { companyId: 'co-B', title: foreignTitle })]);
    const res: any = await service.checkDuplicate({ title: 'x', relatedProjectCode: CODE, type: 'BID_NOTICE' }, { companyId: { in: ['co-A'] } });
    expect(res.pending.map((p: { id: string }) => p.id)).toEqual(['a1']);
  });

  // ── 审查修复（2026-11-24）：恢复被隐藏的冲突草稿不得重新上膛 ──
  // 破坏点：经办人按提示隐藏了多余的草稿，保留的那条到点发出后，若有人从回收站把多余的恢复出来——
  // 它的定时还在、同键又已无待发，闸与定时任务都不会拦，到点再发一条（生产事故同形）
  it('restore：带冲突标记的定时草稿 → 恢复后拆弹定时（变回普通草稿，须经办人重新发布）', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', title: 't', type: 'BID_NOTICE', status: 'HIDDEN', relatedProjectCode: CODE, metadata: {
      scheduledPublishDate: '2099-01-01T09:00+08:00', visibility: 'PUBLIC',
      scheduledPublishError: { message: '旧标记', code: 'SCHEDULED_DUPLICATE_PENDING', at: 't' },
      recycle: { from: 'DRAFT', action: 'HIDDEN', at: 'x' },
    } });
    prisma.announcement.update.mockResolvedValue({ id: 'a1', status: 'DRAFT' });
    await expect(service.restore('a1', { operatorId: 'u1' })).resolves.toMatchObject({ status: 'DRAFT' });
    const data = prisma.announcement.update.mock.calls[0][0].data;
    expect(data.metadata.scheduledPublishDate).toBeUndefined();
    expect(data.metadata.scheduledPublishError).toBeUndefined();
    expect(data.metadata.visibility).toBe('PUBLIC'); // 其余内容原样保留
  });

  it('restore：普通定时草稿（无冲突标记）→ 未到期的定时照旧保留（回归）', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', title: 't', type: 'BID_NOTICE', status: 'HIDDEN', relatedProjectCode: CODE, metadata: {
      scheduledPublishDate: '2099-01-01T09:00+08:00', recycle: { from: 'DRAFT', action: 'HIDDEN', at: 'x' },
    } });
    prisma.announcement.update.mockResolvedValue({ id: 'a1', status: 'DRAFT' });
    await service.restore('a1', { operatorId: 'u1' });
    expect(prisma.announcement.update.mock.calls[0][0].data.metadata.scheduledPublishDate).toBe('2099-01-01T09:00+08:00');
  });

  // ── 审查修复（2026-11-24）：补遗轮次不因编辑页保存而丢 ──
  // 破坏点：互斥键里的轮次每次从 metadata.changeRound 现算，而编辑页的补遗字段清单没有 changeRound、
  // 保存时按表单重建 metadata → 存一轮后键变成「无轮次」，向导再发同一轮补遗时查不到待发，又能建一条
  it('update：补遗草稿经编辑页保存（载荷不带 changeRound）→ 沿用库中的轮次', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'x', title: 't', content: '<p>旧</p>', type: 'ADDENDUM', status: 'DRAFT', relatedProjectCode: CODE, metadata: { changeRound: '1', changes: '旧' } });
    prisma.announcement.findMany.mockResolvedValue([]);
    prisma.announcement.update.mockResolvedValue({ id: 'x', status: 'DRAFT', type: 'ADDENDUM' });
    await service.update('x', { content: '<p>新</p>', type: 'ADDENDUM', metadata: { projectCode: CODE, changes: '新' } });
    expect(prisma.announcement.update.mock.calls[0][0].data.metadata).toEqual({ projectCode: CODE, changes: '新', changeRound: '1' });
  });

  // ── 浏览器验收发现（2026-11-24）：编辑页保存不得冲掉定时任务的失败留痕 ──
  // 破坏点：编辑页按表单重建 metadata，载荷里没有 scheduledPublishError → 整存后留痕消失；定时任务下一分钟
  // 重新写入并再通知一次（存量两条待发时，经办人每存一次稿就多收一条通知、日志多刷一条）
  it('update：编辑页保存（载荷不带失败留痕）→ 沿用库中的 scheduledPublishError，清除只归定时任务', async () => {
    const marker = { message: '请保留正确的一条、隐藏其余同类公告：…', code: 'SCHEDULED_DUPLICATE_PENDING', at: '2026-11-24T01:00:00.000Z' };
    prisma.announcement.findUnique.mockResolvedValue(pendingDraft('x', { metadata: { scheduledPublishDate: FUTURE, scheduledPublishError: marker } }));
    prisma.announcement.findMany.mockResolvedValue([]);
    prisma.announcement.update.mockResolvedValue({ id: 'x', status: 'DRAFT', type: 'BID_NOTICE' });
    await service.update('x', { title: '改标题', status: 'DRAFT', metadata: { scheduledPublishDate: FUTURE } });
    expect(prisma.announcement.update.mock.calls[0][0].data.metadata.scheduledPublishError).toEqual(marker);
  });

  it('update：载荷显式带了 changeRound → 以载荷为准（不被库中旧值覆盖）', async () => {
    prisma.announcement.findUnique.mockResolvedValue({ id: 'x', title: 't', content: '<p>旧</p>', type: 'ADDENDUM', status: 'DRAFT', relatedProjectCode: CODE, metadata: { changeRound: '1', changes: '旧' } });
    prisma.announcement.findMany.mockResolvedValue([]);
    prisma.announcement.update.mockResolvedValue({ id: 'x', status: 'DRAFT', type: 'ADDENDUM' });
    await service.update('x', { metadata: { changes: '新', changeRound: '2' } });
    expect(prisma.announcement.update.mock.calls[0][0].data.metadata.changeRound).toBe('2');
  });

  // ── 审查修复（2026-11-24）：替换请求重复提交不建第二行 ──
  // 破坏点：互斥只在锁外预检一次——同一「替换」请求重复提交时，第二次已看不到被换掉的旧稿（已入回收站），
  // 也不查第一条请求建出的新稿，于是再建一行 N2，两条待发并存。现在互斥检查在锁内做：后到的请求
  // 等第一个提交后再查，直接看到 N1（不在它的确认清单里）→ 409
  it('create：同一「替换」请求重复提交 → 第二次按「已有待发」409，不建第二行', async () => {
    tx.announcement.findMany.mockResolvedValue([pendingDraft('n1')]); // 锁内查到的是第一次请求建出的 N1
    tx.announcement.create.mockImplementation(async ({ data }: any) => ({ id: 'a-new', attachments: [], ...data }));
    const p = service.create(scheduledDto({ supersedePendingScheduledIds: ['a-old'] }), 'u1', {});
    const err = await p.catch((e) => e);
    expect(err?.response?.code).toBe('SCHEDULED_ANNOUNCEMENT_EXISTS');
    expect(err?.response?.items).toEqual([expect.objectContaining({ id: 'n1' })]);
    expect(tx.announcement.create).not.toHaveBeenCalled();
    expect(tx.announcement.updateMany).not.toHaveBeenCalled();
  });

  it('create：锁内只见到确认清单里的旧草稿 → 照常替换建行', async () => {
    tx.announcement.findMany.mockResolvedValue([pendingDraft('a-old')]);
    tx.announcement.findUnique.mockResolvedValue(pendingDraft('a-old'));
    tx.announcement.create.mockImplementation(async ({ data }: any) => ({ id: 'a-new', attachments: [], ...data }));
    const res: any = await service.create(scheduledDto({ supersedePendingScheduledIds: ['a-old'] }), 'u1', {});
    expect(res.id).toBe('a-new');
    expect(res.supersededPendingScheduledIds).toEqual(['a-old']);
  });

  // ── 审查遗留两项（2026-11-24 用户裁定「前两条要补」）──
  // ①替换的是他人创建的草稿时，原作者此前毫无感知——自己的定时草稿悄悄进了回收站、不再定时发布
  it('create：确认替换他人创建的待发草稿 → 替换后通知原作者，写明是哪条、被谁替换', async () => {
    prisma.announcement.findMany.mockResolvedValue([pendingDraft('a-old', { authorId: 'author-old' })]);
    tx.announcement.findUnique.mockResolvedValue(pendingDraft('a-old', { authorId: 'author-old' }));
    tx.announcement.create.mockImplementation(async ({ data }: any) => ({ id: 'a-new', attachments: [], ...data }));
    await service.create(scheduledDto({ supersedePendingScheduledIds: ['a-old'] }), 'u-new', {}, undefined, { operatorId: 'u-new', operatorName: '张三' });
    expect(prisma.notification.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      userId: 'author-old',
      type: 'SCHEDULED_PUBLISH_SUPERSEDED',
      content: expect.stringContaining('询比采购公告 — a-old'),
    }) });
    expect(prisma.notification.create).toHaveBeenCalledWith({ data: expect.objectContaining({ content: expect.stringContaining('张三') }) });
  });

  it('create：替换的是自己创建的待发草稿 → 不另发通知（发布提示里已经告知）', async () => {
    prisma.announcement.findMany.mockResolvedValue([pendingDraft('a-old', { authorId: 'u1' })]);
    tx.announcement.findUnique.mockResolvedValue(pendingDraft('a-old', { authorId: 'u1' }));
    tx.announcement.create.mockImplementation(async ({ data }: any) => ({ id: 'a-new', attachments: [], ...data }));
    await service.create(scheduledDto({ supersedePendingScheduledIds: ['a-old'] }), 'u1', {}, undefined, { operatorId: 'u1', operatorName: '张三' });
    expect(prisma.notification.create).not.toHaveBeenCalled();
  });

  it('create：被替换的旧草稿没有作者（历史数据）→ 不发通知、不影响替换', async () => {
    prisma.announcement.findMany.mockResolvedValue([pendingDraft('a-old', { authorId: null })]);
    tx.announcement.findUnique.mockResolvedValue(pendingDraft('a-old', { authorId: null }));
    tx.announcement.create.mockImplementation(async ({ data }: any) => ({ id: 'a-new', attachments: [], ...data }));
    await expect(service.create(scheduledDto({ supersedePendingScheduledIds: ['a-old'] }), 'u1', {})).resolves.toMatchObject({ supersededPendingScheduledIds: ['a-old'] });
    expect(prisma.notification.create).not.toHaveBeenCalled();
  });

  it('通知类型须登记在共享清单里且不是待办（未登记只会在运行期告警；待办型必须有消解出口，原作者无此事可办）', () => {
    expect(NOTIFICATION_REGISTRY_MAP.SCHEDULED_PUBLISH_SUPERSEDED).toMatchObject({ domain: 'announcement', actionable: false });
  });

  // ②替换落下的「隐藏」操作历史此前没有 IP/浏览器标识，也没有姓名兜底——手动隐藏都有，审计口径不一致
  it('create：替换产生的隐藏历史带操作人姓名/IP/浏览器标识（与手动隐藏同口径）', async () => {
    prisma.announcement.findMany.mockResolvedValue([pendingDraft('a-old')]);
    tx.announcement.findUnique.mockResolvedValue(pendingDraft('a-old'));
    tx.announcement.create.mockImplementation(async ({ data }: any) => ({ id: 'a-new', attachments: [], ...data }));
    await service.create(scheduledDto({ supersedePendingScheduledIds: ['a-old'] }), 'u1', {}, undefined, { operatorId: 'u1', operatorName: 'zhang', ipAddress: '10.0.0.9', userAgent: 'UA-test' });
    expect(prisma.announcementHistory.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      announcementId: 'a-old', action: 'HIDE', status: 'HIDDEN',
      operatorId: 'u1', operatorName: 'zhang', ipAddress: '10.0.0.9', userAgent: 'UA-test',
    }) });
  });

  it('checkDuplicate：同键待发定时草稿单列 pending；已发布查重 matches 口径不变', async () => {
    prisma.announcement.findMany
      .mockResolvedValueOnce([])                       // 已发布/已归档查重
      .mockResolvedValueOnce([pendingDraft('a-old')]); // 待发定时草稿
    const res: any = await service.checkDuplicate({ title: '无关标题', relatedProjectCode: CODE, type: 'BID_NOTICE' });
    expect(res.matches).toEqual([]);
    expect(res.pending).toEqual([expect.objectContaining({ id: 'a-old', scheduledPublishDate: FUTURE })]);
  });

  // ── 建行加锁（2026-11-24 用户裁定）：同时到达的同项目建行请求排队 ──
  // 破坏点：互斥检查与建行不在同一临界区——两个请求都先查到「没有待发」再各建一条
  it('create：有互斥键的建行 = 锁项目行 → 查待发 → 建行，三步在同一事务内依次发生（建行走事务客户端）', async () => {
    tx.projectManagementItem.findUnique.mockResolvedValue({ id: 'pmi-1' });
    const order: string[] = [];
    tx.$queryRaw.mockImplementation(async () => { order.push('lock'); return []; });
    tx.announcement.findMany.mockImplementation(async () => { order.push('lookup'); return []; });
    tx.announcement.create.mockImplementation(async () => { order.push('create'); return { id: 'n1', attachments: [] }; });
    await expect(service.create(scheduledDto(), 'u1', {})).resolves.toMatchObject({ id: 'n1' });
    expect(order).toEqual(['lock', 'lookup', 'create']);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(tx.$queryRaw.mock.calls[0][0].sql).toContain('FROM "ProjectManagementItem"');
    expect(tx.$queryRaw.mock.calls[0][0].sql).toContain('FOR UPDATE');
    expect(tx.$queryRaw.mock.calls[0][0].values).toEqual(['pmi-1']);
    expect(prisma.announcement.create).not.toHaveBeenCalled();
  });

  it('create：编号只对得上投标项目（无立项）→ 锁投标项目行', async () => {
    tx.bidProject.findUnique.mockResolvedValue({ id: 'bp-1' });
    tx.announcement.create.mockResolvedValue({ id: 'n1', attachments: [] });
    await expect(service.create(scheduledDto(), 'u1', {})).resolves.toMatchObject({ id: 'n1' });
    expect(tx.$queryRaw.mock.calls[0][0].sql).toContain('FROM "BidProject"');
    expect(tx.$queryRaw.mock.calls[0][0].sql).toContain('FOR UPDATE');
    expect(tx.$queryRaw.mock.calls[0][0].values).toEqual(['bp-1']);
  });

  it('create：编号对不上任何项目 → 无行可锁，互斥检查与建行仍在同一事务内', async () => {
    tx.announcement.create.mockResolvedValue({ id: 'n1', attachments: [] });
    await expect(service.create(scheduledDto(), 'u1', {})).resolves.toMatchObject({ id: 'n1' });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(tx.announcement.findMany).toHaveBeenCalledTimes(1);
  });

  it('create：没有互斥键（政策类、无项目编号）→ 直接建行，不开事务不加锁', async () => {
    prisma.announcement.create.mockResolvedValue({ id: 'p1', attachments: [] });
    await expect(service.create({ title: '政策', content: '<p>c</p>', type: 'POLICY', status: 'PUBLISHED', aiSummary: 'x' } as any, 'u1', {})).resolves.toMatchObject({ id: 'p1' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('update：普通草稿存成定时草稿同样先锁项目行、再查待发、再写入', async () => {
    tx.projectManagementItem.findUnique.mockResolvedValue({ id: 'pmi-1' });
    const order: string[] = [];
    tx.$queryRaw.mockImplementation(async () => { order.push('lock'); return []; });
    tx.announcement.findMany.mockImplementation(async () => { order.push('lookup'); return []; });
    tx.announcement.update.mockImplementation(async () => { order.push('write'); return { id: 'x', status: 'DRAFT', type: 'BID_NOTICE' }; });
    prisma.announcement.findUnique.mockResolvedValue({ id: 'x', title: 't', content: 'c', type: 'BID_NOTICE', status: 'DRAFT', relatedProjectCode: CODE, metadata: {} });
    await expect(service.update('x', { metadata: { scheduledPublishDate: FUTURE } })).resolves.toMatchObject({ id: 'x' });
    expect(order).toEqual(['lock', 'lookup', 'write']);
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });

  // 这把锁的 409 原先只认 e.code === 'P2034'，私有库上真撞出来的死锁是后两种形态（2026-12-16 遗留小项 Task 6）
  const DEADLOCKS: Array<[string, () => unknown]> = [
    ['P2034', () => Object.assign(new Error('Transaction failed due to a write conflict or a deadlock'), { code: 'P2034' })],
    ['原生查询', () => new Prisma.PrismaClientKnownRequestError('Raw query failed. Code: `40P01`.', { code: 'P2010', clientVersion: 'test', meta: { code: '40P01' } })],
    ['事务里的模型查询', () => new Prisma.PrismaClientUnknownRequestError('… PostgresError { code: "40P01", message: "deadlock detected" } …', { clientVersion: 'test' })],
  ];

  it.each(DEADLOCKS)('create：锁等待被数据库判成死锁（%s）→ 409 TX_CONFLICT 提示重试，不裸露 500', async (_, mk) => {
    prisma.$transaction.mockRejectedValue(mk());
    await expect(service.create(scheduledDto(), 'u1', {})).rejects.toMatchObject({ response: { code: 'TX_CONFLICT' } });
  });

  it('create：别的数据库报错不转 409——原样上抛，交给异常过滤器', async () => {
    const other = new Prisma.PrismaClientKnownRequestError('Raw query failed. Code: `23505`.', { code: 'P2010', clientVersion: 'test', meta: { code: '23505' } });
    prisma.$transaction.mockRejectedValue(other);
    await expect(service.create(scheduledDto(), 'u1', {})).rejects.toBe(other);
  });
});

describe('AnnouncementService — 发布入口项目归属校验（2026-11-24 用户裁定）', () => {
  // 背景：公告与项目只靠编号字符串关联，此前任何内部账号都能给他公司的项目编号发布公告——信息发布中心
  // 打开一条采购公告草稿、把「项目编号」改成别家的再点发布即可。发布联动会改写他公司投标项目的名称/
  // 时间/预算，公告挂到人家项目下、通知全部供应商。项目管理里写权限归创建人，公告发布却不设防。
  let service: AnnouncementService;
  let prisma: any;
  let tx: any;
  const CODE = 'OTHER-CO-XB-2026';
  const mine = { all: false, companyIds: ['co-B'] };   // 登录人：乙公司
  const project = (extra: Record<string, any> = {}) => ({ id: 'pmi-x', companyId: 'co-A', createdById: 'u-their', ...extra });
  const scheduled = (extra: Record<string, any> = {}) => ({
    title: 't', content: '<p>c</p>', type: 'BID_NOTICE', status: 'DRAFT', relatedProjectCode: CODE, aiSummary: 'x',
    metadata: { scheduledPublishDate: '2099-01-01T09:00' }, ...extra,
  });

  beforeEach(async () => {
    tx = {
      announcement: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn(), create: jest.fn().mockResolvedValue({ id: 'new', attachments: [] }), update: jest.fn().mockResolvedValue({ id: 'd1', status: 'DRAFT', type: 'BID_NOTICE' }), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
      bidProject: { findUnique: jest.fn().mockResolvedValue(null) },
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    prisma = {
      announcement: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]), create: jest.fn().mockResolvedValue({ id: 'new', attachments: [] }), update: jest.fn().mockResolvedValue({ id: 'd1', status: 'DRAFT', type: 'BID_NOTICE' }) },
      announcementHistory: { create: jest.fn().mockResolvedValue({}) },
      notification: { create: jest.fn().mockResolvedValue({}) },
      projectManagementItem: { findUnique: jest.fn() },
      projectManagementStage: { findFirst: jest.fn() },
      attachment: { findUnique: jest.fn() },
      // 赋码闸若被走到会查这张表；项目缺码且未注入自愈服务 → 400 GB_CODE_REQUIRED
      bidProject: { findFirst: jest.fn().mockResolvedValue({ id: 'bp-x', gbProcureCode: null, projectManagementItemId: 'pmi-x' }), findUnique: jest.fn() },
      bidSupervisionLog: { create: jest.fn().mockResolvedValue({}) },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnnouncementService,
        { provide: PrismaService, useValue: prisma },
        { provide: AnnouncementAiService, useValue: { summarize: jest.fn().mockResolvedValue(null), looksLikePromptLeak: jest.fn().mockReturnValue(false) } },
        { provide: SunshinePushService, useValue: { onPublish: jest.fn() } },
      ],
    }).compile();
    service = module.get(AnnouncementService);
  });
  /** 按编号能查到的项目行；onBidProject=true 表示只在投标项目表里查得到 */
  const stubProject = (row: any, onBidProject = false) => {
    prisma.projectManagementItem.findUnique.mockResolvedValue(onBidProject ? null : row);
    prisma.bidProject.findUnique.mockResolvedValue(onBidProject ? row : null);
  };
  const createdNothing = () => {
    expect(prisma.announcement.create).not.toHaveBeenCalled();
    expect(tx.announcement.create).not.toHaveBeenCalled();
  };

  it('他公司项目、非创建人：建定时草稿 → 403 COMPANY_SCOPE_FORBIDDEN，零建行', async () => {
    stubProject(project());
    const p = service.create(scheduled(), 'u-me', {}, mine);
    const err = await p.catch((e) => e);
    expect(err?.response?.code).toBe('COMPANY_SCOPE_FORBIDDEN');
    expect(err?.response?.error).toContain('不属于本公司');
    expect(err.getStatus()).toBe(403);
    createdNothing();
  });

  it('他公司项目、非创建人：即时发布 → 403，且先于一切有副作用的闸（赋码闸都没轮到）', async () => {
    stubProject(project());
    await expect(service.create(scheduled({ status: 'PUBLISHED' }), 'u-me', {}, mine)).rejects.toMatchObject({ response: { code: 'COMPANY_SCOPE_FORBIDDEN' } });
    expect(prisma.bidProject.findFirst).not.toHaveBeenCalled();
    createdNothing();
  });

  it.each<[string, any, any, string | undefined, boolean]>([
    ['项目归属公司就是登录人公司', project({ companyId: 'co-B' }), mine, 'u-me', false],
    ['管理员（不限公司）', project(), { all: true }, 'u-admin', false],
    ['项目创建人，即使已调离公司', project({ createdById: 'u-me' }), mine, 'u-me', false],
    ['项目无归属公司（历史数据）', project({ companyId: null }), mine, 'u-me', false],
    ['编号对不上任何项目', null, mine, 'u-me', false],
    ['只对得上投标项目且属本公司', { companyId: 'co-B' }, mine, 'u-me', true],
    ['没有登录人上下文（定时任务等内部调用）', project(), undefined, undefined, false],
  ])('放行：%s', async (_label, row, scope, actor, onBidProject) => {
    stubProject(row, onBidProject);
    await expect(service.create(scheduled(), actor, {}, scope)).resolves.toMatchObject({ id: 'new' });
    expect(tx.announcement.create).toHaveBeenCalledTimes(1);
  });

  it('无登录人上下文时不查项目归属（内部调用不该因为登录人范围被拦）', async () => {
    stubProject(project());
    await service.create(scheduled(), undefined, {});
    expect(prisma.projectManagementItem.findUnique).not.toHaveBeenCalled();
  });

  it('只对得上投标项目且属他公司 → 同样 403', async () => {
    stubProject({ companyId: 'co-A' }, true);
    await expect(service.create(scheduled(), 'u-me', {}, mine)).rejects.toMatchObject({ response: { code: 'COMPANY_SCOPE_FORBIDDEN' } });
    createdNothing();
  });

  it('无项目编号（政策类）→ 不查项目归属，照常建成', async () => {
    await expect(service.create({ title: '政策', content: '<p>c</p>', type: 'POLICY', status: 'PUBLISHED', aiSummary: 'x' } as any, 'u-me', {}, mine)).resolves.toMatchObject({ id: 'new' });
    expect(prisma.projectManagementItem.findUnique).not.toHaveBeenCalled();
  });

  const draftOf = (authorId: string) => ({ id: 'd1', title: 't', content: 'c', type: 'BID_NOTICE', status: 'DRAFT', relatedProjectCode: CODE, authorId, metadata: {} });

  it('update：把他公司项目编号挂到草稿上保存 → 403、零写入', async () => {
    stubProject(project());
    prisma.announcement.findUnique.mockResolvedValue({ ...draftOf('u-me'), relatedProjectCode: null, metadata: {} });
    await expect(service.update('d1', { relatedProjectCode: CODE }, mine, 'u-me')).rejects.toMatchObject({ response: { code: 'COMPANY_SCOPE_FORBIDDEN' } });
    expect(prisma.announcement.update).not.toHaveBeenCalled();
    expect(tx.announcement.update).not.toHaveBeenCalled();
  });

  it('update：批量发布只带 status、草稿挂的是他公司项目 → 403、零写入（也不触发终止闸的回收动作）', async () => {
    stubProject(project());
    prisma.announcement.findUnique.mockResolvedValue(draftOf('u-their'));
    await expect(service.update('d1', { status: 'PUBLISHED' }, mine, 'u-me')).rejects.toMatchObject({ response: { code: 'COMPANY_SCOPE_FORBIDDEN' } });
    expect(prisma.announcement.update).not.toHaveBeenCalled();
    expect(tx.announcement.update).not.toHaveBeenCalled();
  });

  it('update：按操作人判、不按草稿作者判——本公司同事可保存，他公司的人即使是草稿所在公司的…也不能替他公司项目保存', async () => {
    stubProject(project()); // 项目归甲公司
    prisma.announcement.findUnique.mockResolvedValue(draftOf('u-their')); // 草稿作者是甲公司的人
    // 甲公司的人（与项目同公司）保存 → 放行（编辑页保存恒带项目编号，这里照真实载荷写）
    await expect(service.update('d1', { title: '改标题', relatedProjectCode: CODE }, { all: false, companyIds: ['co-A'] }, 'u-their')).resolves.toMatchObject({ id: 'd1' });
    // 乙公司的人来保存同一条草稿 → 403
    prisma.announcement.update.mockClear();
    prisma.announcement.findUnique.mockResolvedValue(draftOf('u-their'));
    await expect(service.update('d1', { title: '改标题', relatedProjectCode: CODE }, mine, 'u-me')).rejects.toMatchObject({ response: { code: 'COMPANY_SCOPE_FORBIDDEN' } });
    expect(prisma.announcement.update).not.toHaveBeenCalled();
    // 只改标题、不带项目编号、也不发布（不涉及项目关联的纯文本保存）→ 不校验归属，照常保存
    prisma.announcement.findUnique.mockResolvedValue(draftOf('u-their'));
    await expect(service.update('d1', { title: '只改标题' }, mine, 'u-me')).resolves.toMatchObject({ id: 'd1' });
  });

  it('update：普通草稿存成定时草稿（载荷不带项目编号）→ 按库中的项目编号校验归属', async () => {
    stubProject(project());
    prisma.announcement.findUnique.mockResolvedValue(draftOf('u-me'));
    await expect(service.update('d1', { metadata: { scheduledPublishDate: '2099-01-01T09:00' } }, mine, 'u-me')).rejects.toMatchObject({ response: { code: 'COMPANY_SCOPE_FORBIDDEN' } });
    expect(tx.announcement.update).not.toHaveBeenCalled();
  });
});

describe('AnnouncementService — 公开端白名单投影（审计第 5 处）', () => {
  let service: AnnouncementService;
  let prisma: any;

  /** 一条「什么都有」的公告行：管理端才该见的列、敏感的 metadata、招标文件、带存储键的附件 */
  const FULL_ROW = {
    id: 'w1', title: '标题', type: 'BID_NOTICE', status: 'PUBLISHED',
    content: '<p>正文</p><p>第二段</p>', summary: '摘要', aiSummary: 'AI 摘要',
    publishDate: new Date('2026-11-01T00:00:00Z'), publicityEnd: null, viewCount: 7,
    relatedProjectCode: 'P-1', companyName: '某公司', isTop: true, createdAt: new Date('2026-11-01T00:00:00Z'),
    updatedAt: new Date('2026-11-02T00:00:00Z'), authorId: 'u-9', companyId: 'co-9', dataClass: 'public_mandatory', dataDomain: 'trade',
    metadata: { projectCode: 'P-1', budget: '100', deadline: '2026-12-01T00:00:00Z', downloadPassword: 'pw', restrictedSupplierIds: ['S1'], recycle: { by: '张三' } },
    attachments: [{ id: 'att1', title: '附件', announcementId: 'w1', fileAssetId: 'fa1', createdAt: 'x', fileAsset: { id: 'fa1', key: 'uploads/x.pdf', originalName: 'x.pdf', size: 3, mimeType: 'application/pdf' } }],
    bidDocument: { id: 'bd', title: '招标文件' },
  };
  const sortedKeys = (row: object) => Object.keys(row).sort();
  const LIVE_KEYS = ['id', 'title', 'type', 'status', 'summary', 'content', 'aiSummary', 'publishDate', 'publicityEnd', 'viewCount', 'relatedProjectCode', 'companyName', 'isTop', 'createdAt', 'attachments', 'metadata'].sort();
  const SHELL_KEYS = ['id', 'title', 'type', 'status', 'summary', 'content', 'aiSummary', 'publishDate', 'publicityEnd', 'viewCount', 'relatedProjectCode', 'companyName', 'isTop', 'createdAt', 'metadata', 'titleOnly', 'offlinedReason'].sort();
  const KEEP = { projectCode: 'P-1', budget: '100', deadline: '2026-12-01T00:00:00Z' };
  /** 修复前会随整行外发的东西 */
  const LEAKS = ['downloadPassword', 'restrictedSupplierIds', 'recycle', 'uploads/x.pdf', 'authorId', 'companyId', 'bidDocument', 'updatedAt'];

  beforeEach(async () => {
    prisma = {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
      announcement: { findUnique: jest.fn(), count: jest.fn().mockResolvedValue(1), findMany: jest.fn(), update: jest.fn().mockResolvedValue({}) },
      supplierCompanyLink: { findMany: jest.fn().mockResolvedValue([{ companyId: 'co-9' }]) },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnnouncementService,
        { provide: PrismaService, useValue: prisma },
        { provide: AnnouncementAiService, useValue: {} },
        { provide: SunshinePushService, useValue: { onPublish: jest.fn() } },
      ],
    }).compile();
    service = module.get(AnnouncementService);
  });

  it('publicList：顶层只出白名单字段，metadata 只留白名单键，附件不带存储键', async () => {
    prisma.announcement.findMany.mockResolvedValue([FULL_ROW]);
    const res = await service.publicList({});
    expect(sortedKeys(res.items[0])).toEqual(LIVE_KEYS);
    expect(res.items[0].metadata).toEqual(KEEP);
    expect(res.items[0].attachments).toEqual([{ id: 'att1', title: '附件', fileAsset: { id: 'fa1', originalName: 'x.pdf', size: 3, mimeType: 'application/pdf' } }]);
    expect(res.items[0].content).toBe('<p>正文</p><p>第二段</p>');
    for (const leak of LEAKS) expect(JSON.stringify(res)).not.toContain(leak);
  });

  it('getPublic：匿名详情是同一投影', async () => {
    prisma.announcement.findUnique.mockResolvedValue(FULL_ROW);
    const detail = await service.getPublic('w1');
    expect(sortedKeys(detail)).toEqual(LIVE_KEYS);
    expect(detail.metadata).toEqual(KEEP);
    for (const leak of LEAKS) expect(JSON.stringify(detail)).not.toContain(leak);
  });

  it.each([
    ['公示期满', { publicityEnd: new Date(Date.now() - 1000) }, 'PUBLICITY_ENDED'],
    ['已下线（ARCHIVED）', { status: 'ARCHIVED' }, 'OFFLINED'],
    ['回收站（HIDDEN）', { status: 'HIDDEN' }, 'RECYCLED'],
  ])('getPublic：%s → 精简标题壳，不计浏览', async (_name, patch, reason) => {
    prisma.announcement.findUnique.mockResolvedValue({ ...FULL_ROW, ...patch });
    const shell = await service.getPublic('w1');
    expect(sortedKeys(shell)).toEqual(SHELL_KEYS);
    expect(shell).toMatchObject({ titleOnly: true, offlinedReason: reason, content: '', summary: null, aiSummary: null });
    expect(shell.metadata).toEqual({ projectCode: 'P-1', deadline: '2026-12-01T00:00:00Z' });
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });

  it('publicList：已下线的行同样出精简标题壳', async () => {
    prisma.announcement.findMany.mockResolvedValue([{ ...FULL_ROW, status: 'ARCHIVED' }]);
    const shell = (await service.publicList({})).items[0];
    expect(sortedKeys(shell)).toEqual(SHELL_KEYS);
    expect(shell.metadata).toEqual({ projectCode: 'P-1', deadline: '2026-12-01T00:00:00Z' });
  });

  it('supplierList：公开公告带 visibility=PUBLIC，其余与匿名投影一致', async () => {
    prisma.announcement.findMany.mockImplementation((args: any) => Promise.resolve(args?.select?.id ? [] : [FULL_ROW]));
    const res = await service.supplierList({}, 'S1');
    expect(sortedKeys(res.items[0])).toEqual([...LIVE_KEYS, 'visibility'].sort());
    expect(res.items[0].visibility).toBe('PUBLIC');
    expect(res.items[0].metadata).toEqual(KEEP);
    for (const leak of LEAKS) expect(JSON.stringify(res)).not.toContain(leak);
  });

  it('supplierList：定向公告对被点名的供应商出 RESTRICTED 标记，点名名单本身不出', async () => {
    const restricted = { ...FULL_ROW, metadata: { ...FULL_ROW.metadata, visibility: 'RESTRICTED', restrictedSupplierIds: ['S1'] } };
    prisma.announcement.findMany.mockImplementation((args: any) => Promise.resolve(args?.select?.id ? [{ id: 'w1', metadata: restricted.metadata }] : [restricted]));
    const res = await service.supplierList({}, 'S1');
    expect(res.items[0].visibility).toBe('RESTRICTED');
    expect(res.items[0].metadata).toEqual(KEEP);
    expect(JSON.stringify(res)).not.toContain('restrictedSupplierIds');
  });

  it('管理端接口不受影响：list 与 get 照旧返回整行', async () => {
    prisma.announcement.findMany.mockResolvedValue([FULL_ROW]);
    prisma.announcement.findUnique.mockResolvedValue(FULL_ROW);
    expect(Object.keys((await service.list({})).items[0])).toContain('authorId');
    expect(Object.keys(await service.get('w1'))).toContain('bidDocument');
  });
});

describe('AnnouncementService — getParticipants IP 透出（2026-12-07）', () => {
  let service: AnnouncementService;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      announcement: { findUnique: jest.fn() },
      bidProject: { findUnique: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) },
      procurementProject: { findUnique: jest.fn().mockResolvedValue(null) },
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn() },
      bidSupplier: { findMany: jest.fn().mockResolvedValue([]) },
      supplierBidSubmission: { findMany: jest.fn().mockResolvedValue([]) },
      supplierBidIntent: { findMany: jest.fn().mockResolvedValue([]) },
      bidDocument: { findUnique: jest.fn().mockResolvedValue(null) },
      bidDocumentAccess: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnnouncementService,
        { provide: PrismaService, useValue: prisma },
        { provide: AnnouncementAiService, useValue: {} },
        { provide: SunshinePushService, useValue: { onPublish: jest.fn() } },
      ],
    }).compile();
    service = module.get(AnnouncementService);
  });

  it('三源 IP 各归各位、缺省 null：下载/意向/递交互不串列', async () => {
    prisma.announcement.findUnique.mockResolvedValue({
      id: 'ann1', type: 'BID_NOTICE', title: '某公告', relatedProjectCode: 'C1', companyId: null,
    });
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'bp-1', name: '项目', projectCode: 'C1', stage: 'SUBMIT', deadline: null });
    prisma.bidDocument.findUnique.mockResolvedValue({ id: 'doc-1' });
    prisma.bidDocumentAccess.findMany.mockResolvedValue([
      { supplierId: 's1', supplier: { name: '甲', tags: [] }, lastDownloadAt: new Date('2026-12-07T01:00:00Z'), downloadCount: 2, lastDownloadIp: '1.1.1.1' },
    ]);
    prisma.supplierBidSubmission.findMany.mockResolvedValue([
      { supplierId: 's1', status: 'submitted', submittedAt: new Date('2026-12-07T02:00:00Z'), submittedIp: '3.3.3.3' },
    ]);
    prisma.supplierBidIntent.findMany.mockResolvedValue([
      { supplierId: 's2', confirmedAt: new Date('2026-12-07T03:00:00Z'), confirmedIp: '2.2.2.2', supplier: { name: '乙', tags: [] } },
    ]);
    const r = await service.getParticipants('ann1');
    const jia = r.suppliers.find((s: any) => s.supplierName === '甲')!;
    expect(jia.lastDownloadIp).toBe('1.1.1.1');
    expect(jia.submittedIp).toBe('3.3.3.3');
    expect(jia.confirmedIp).toBeNull(); // 甲没确认过意向
    const yi = r.suppliers.find((s: any) => s.supplierName === '乙')!;
    expect(yi.confirmedIp).toBe('2.2.2.2');
    expect(yi.lastDownloadIp).toBeNull();
    expect(yi.submittedIp).toBeNull();
  });

  it('存量行无 IP → 字段 null 透出（前端按 null 不渲染）', async () => {
    prisma.announcement.findUnique.mockResolvedValue({
      id: 'ann2', type: 'BID_NOTICE', title: '某公告', relatedProjectCode: 'C2', companyId: null,
    });
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'bp-2', name: '项目', projectCode: 'C2', stage: 'SUBMIT', deadline: null });
    prisma.bidDocument.findUnique.mockResolvedValue({ id: 'doc-2' });
    prisma.bidDocumentAccess.findMany.mockResolvedValue([
      { supplierId: 's1', supplier: { name: '甲', tags: [] }, lastDownloadAt: new Date('2026-12-06T01:00:00Z'), downloadCount: 1, lastDownloadIp: null },
    ]);
    const r = await service.getParticipants('ann2');
    expect(r.suppliers[0].lastDownloadIp).toBeNull();
    expect(r.suppliers[0].confirmedIp).toBeNull();
    expect(r.suppliers[0].submittedIp).toBeNull();
  });
});
