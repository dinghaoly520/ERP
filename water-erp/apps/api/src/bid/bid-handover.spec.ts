import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException, BadRequestException } from '@nestjs/common';
import { BidService } from './bid.service';
import { BidOpeningRecordService } from './bid-opening-record.service';
import { BidScoreStandardService } from './bid-score-standard.service';
import { DEFAULT_OPENING_FIELDS } from './opening-field-config.util';
import { GbCodeService } from '../common/gb-code.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { ClarificationAiService } from './clarification-ai.service';
import { BidGateway } from './bid.gateway';
import { ScoreStandardValidator } from './score-standard-validator.service';
import { StorageService } from '../storage/storage.service';
import { PriceFormulaService } from './price-formula.service';
import { AdminKeyService } from '../common/crypto/admin-keystore.service';
import { DualEnvelopeService } from '../common/crypto/dual-envelope.service';
import { SignatureService } from '../common/crypto/signature.service';

jest.mock('../upload/minio.client', () => ({
  minioClient: { getObject: jest.fn().mockResolvedValue({}), putObject: jest.fn().mockResolvedValue({}) },
  MINIO_BUCKET: 'test-bucket',
}));

function makePrismaMock() {
  const tx: any = {
    $queryRaw: jest.fn(),
    bidProject: { findUnique: jest.fn() },
    bidOpeningSession: { findUnique: jest.fn(), update: jest.fn() },
    // completeOpening 事务内 TOCTOU 复查：tx.bidSupplier.findMany（空列表 = 无未终局供应商）
    bidSupplier: { findMany: jest.fn().mockResolvedValue([]) },
    // P1-5b：事务内参标过滤也查 tx.supplierBidSubmission（默认空 → 全部按 submitStatus 兜底）
    supplierBidSubmission: { findMany: jest.fn().mockResolvedValue([]) },
    fileAsset: { create: jest.fn(), upsert: jest.fn() },
    bidSupervisionLog: { create: jest.fn() },
    auditLog: { create: jest.fn() },
  };
  const prisma: any = {
    bidProject: { findUnique: jest.fn() },
    bidOpeningSession: { findUnique: jest.fn() },
    bidSupplier: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn() },
    bidOpeningRecord: { findMany: jest.fn().mockResolvedValue([]) },
    // 2026-10-09 串号修复：移交通知定向解析创建人（宿主 PMI.createdById）；默认 null=解析失败
    projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
    // §5.5b（Task 18）：buildHandoverPackage 解密明文指纹段查 submission（默认空 → 旧项目零变化）
    supplierBidSubmission: { findMany: jest.fn().mockResolvedValue([]) },
    bidSupervisionLog: { findMany: jest.fn().mockResolvedValue([]) },
    // P2-2（2026-09-22）：会场交流全量入包查询（默认空 → 旧用例零变化）
    openingHallMessage: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn(async (cb: any) => cb(tx)),
    __tx: tx,
  };
  return prisma;
}

async function buildService(prisma: any) {
  const moduleRef: TestingModule = await Test.createTestingModule({
    providers: [
      BidService,
      BidOpeningRecordService,
      BidScoreStandardService,
      { provide: PrismaService, useValue: prisma },
      { provide: GbCodeService, useValue: { allocateProjectCode: async () => 'GB-TEST', allocateProcureCode: async () => 'GB-PROC-TEST' } },
      { provide: NotificationService, useValue: { sendToRole: jest.fn().mockResolvedValue(undefined), sendToUser: jest.fn().mockResolvedValue(undefined), create: jest.fn() } },
      { provide: ScoreStandardValidator, useValue: { assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } },
      // 与 bid.service.spec.ts 同口径（BidService 构造器第 4 参）
      { provide: PriceFormulaService, useValue: { calculate: jest.fn().mockReturnValue(new Map()), getOverCeilingSuppliers: jest.fn().mockReturnValue([]) } },
      { provide: ClarificationAiService, useValue: {} },
      { provide: BidGateway, useValue: { notifyOpeningCompleted: jest.fn(), notifySupervisionLog: jest.fn(), notifyStageChange: jest.fn() } },
      { provide: StorageService, useValue: { upload: jest.fn().mockResolvedValue(undefined) } },
      // BidService 构造器中 @InjectQueue 的可选队列：提供空令牌避免 DI 报错
      { provide: 'BullQueue_tender-processing', useValue: {} },
      // Task 12 新增构造依赖（Nest 测试模块不自动实例化未注册 provider）
      { provide: AdminKeyService, useValue: { readPrivateKey: jest.fn(), getActiveCert: jest.fn(), ensureBootstrap: jest.fn(), generate: jest.fn() } },
      { provide: DualEnvelopeService, useValue: { decryptOuterFile: jest.fn(), verifyFieldsCommit: jest.fn() } },
      // A-143（Task 4）：BidService 构造器新增 SignatureService（verifyClarificationReply 用）
      { provide: SignatureService, useValue: { verify: jest.fn().mockReturnValue(false) } },
    ],
  }).compile();
  return moduleRef.get(BidService);
}

describe('completeOpening / assertOpeningDone', () => {
  const OPENING_PROJECT = { id: 'p1', projectCode: 'C1', name: '测试项目', stage: 'OPENING', procurementMethod: '公开招标', openTime: new Date('2026-07-01'), deadline: new Date('2026-06-30'), projectManagementItemId: 'pm1' };
  const SESSION = { projectId: 'p1', host: '李主任', supervisor: '周老师', status: '待开标', decryptWindowStart: new Date(), decryptWindowEnd: new Date() };

  it('开标未完成（有供应商未解密）→ 409 OPENING_NOT_DONE 且带名单', async () => {
    const prisma = makePrismaMock();
    const svc = await buildService(prisma);
    prisma.bidProject.findUnique.mockResolvedValue({ id: 'p1', projectCode: 'C1', name: '测试项目', stage: 'OPENING', procurementMethod: '公开招标', openTime: new Date(), deadline: new Date(), projectManagementItemId: null });
    prisma.bidOpeningSession.findUnique.mockResolvedValue({ projectId: 'p1', host: '主持', supervisor: '监督', status: '待开标' });
    prisma.bidSupplier.findMany.mockResolvedValue([
      { supplierName: '甲公司', supplierId: 's1', decryptStatus: 'PENDING', confirmStatus: 'PENDING', submitStatus: '已提交' },
    ]);
    prisma.supplierBidSubmission.findMany.mockResolvedValue([{ supplierId: 's1', status: 'submitted' }]);
    await expect(svc.completeOpening('p1', 'user1')).rejects.toMatchObject({
      status: 409,
      response: { code: 'OPENING_NOT_DONE' },
    });
  });

  it('非 OPENING 阶段 → 409 OPENING_STAGE_REQUIRED', async () => {
    const prisma = makePrismaMock();
    const svc = await buildService(prisma);
    prisma.bidProject.findUnique.mockResolvedValue({ ...OPENING_PROJECT, stage: 'EVALUATING' });
    await expect(svc.completeOpening('p1')).rejects.toMatchObject({ response: { code: 'OPENING_STAGE_REQUIRED' } });
  });

  it('OPENING 但未组建会话 → 409 SESSION_NOT_FOUND', async () => {
    const prisma = makePrismaMock();
    const svc = await buildService(prisma);
    prisma.bidProject.findUnique.mockResolvedValue(OPENING_PROJECT);
    prisma.bidOpeningSession.findUnique.mockResolvedValue(null);
    await expect(svc.completeOpening('p1')).rejects.toMatchObject({ response: { code: 'SESSION_NOT_FOUND' } });
  });

  it('正常移交：生成文件包、写 FileAsset、会话置「开标完成」、stage 保持 OPENING', async () => {
    const prisma = makePrismaMock();
    const svc = await buildService(prisma);
    prisma.bidProject.findUnique.mockResolvedValue(OPENING_PROJECT);
    prisma.bidOpeningSession.findUnique.mockResolvedValue(SESSION);
    prisma.__tx.bidOpeningSession.findUnique.mockResolvedValue(SESSION);
    prisma.__tx.fileAsset.upsert.mockResolvedValue({ id: 'asset_1', key: 'bid-opening-handover/p1.json' });
    prisma.__tx.bidOpeningSession.update.mockResolvedValue({ ...SESSION, status: '开标完成', handoverAt: new Date(), handoverAssetId: 'asset_1' });
    prisma.__tx.bidProject.findUnique.mockResolvedValue(OPENING_PROJECT); // lockAndReassertStage 复查
    const r = await svc.completeOpening('p1', 'user1');
    expect(r.handoverAssetId).toBe('asset_1');
    expect(r.downloadUrl).toBe('/api/upload/files/asset_1');
    expect(prisma.__tx.bidOpeningSession.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: '开标完成' }),
    }));
    // 终审 must-fix #2：移交包 fileAsset 须 upsert——MinIO 上传在事务前且 payload 含 generatedAt，
    // 亚秒级并发下第二笔先覆盖 MinIO 再裸 create 撞 key @unique（P2002 → 500）；upsert 的 update 段
    // 同步刷新 size/sha256，DB 指纹不与 MinIO 内容分叉（N3/P1-17 同款）
    expect(prisma.__tx.fileAsset.create).not.toHaveBeenCalled();
    expect(prisma.__tx.fileAsset.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { key: 'bid-opening-handover/p1.json' },
      create: expect.objectContaining({
        key: 'bid-opening-handover/p1.json',
        originalName: '开标文件包-C1.json',
        mimeType: 'application/json',
        category: 'bid_opening_handover',
        uploaderId: 'user1',
      }),
      update: expect.objectContaining({ sha256: expect.any(String), size: expect.any(Number), uploaderId: 'user1' }),
    }));
  });

  it('幂等：已「开标完成」直接返回既有 asset，不再上传', async () => {
    const prisma = makePrismaMock();
    const svc = await buildService(prisma);
    const done = { ...SESSION, status: '开标完成', handoverAt: new Date(), handoverAssetId: 'asset_old' };
    prisma.bidProject.findUnique.mockResolvedValue(OPENING_PROJECT);
    prisma.bidOpeningSession.findUnique.mockResolvedValue(done);
    const storage = (svc as any).storage as { upload: jest.Mock };
    const r = await svc.completeOpening('p1');
    expect(r.handoverAssetId).toBe('asset_old');
    expect(storage.upload).not.toHaveBeenCalled();
  });

  it('并发幂等：事务内复查已移交 → 返回既有会话', async () => {
    const prisma = makePrismaMock();
    const svc = await buildService(prisma);
    prisma.bidProject.findUnique.mockResolvedValue(OPENING_PROJECT);
    prisma.bidOpeningSession.findUnique.mockResolvedValue(SESSION); // 事务外看未移交
    prisma.__tx.bidProject.findUnique.mockResolvedValue(OPENING_PROJECT); // lockAndReassertStage 复查
    prisma.__tx.bidOpeningSession.findUnique.mockResolvedValue({ ...SESSION, status: '开标完成', handoverAt: new Date(), handoverAssetId: 'asset_race' });
    const r = await svc.completeOpening('p1');
    expect(r.handoverAssetId).toBe('asset_race');
    expect(prisma.__tx.fileAsset.create).not.toHaveBeenCalled();
    expect(prisma.__tx.fileAsset.upsert).not.toHaveBeenCalled(); // 早退路径零写入
  });

  // ── P2-2（2026-09-22 用户裁定）：会场交流（公聊+私聊）全量入开标文件包 ──
  const TERMINAL_SUPPLIER = {
    id: 'bs1', supplierId: 's1', supplierName: '甲公司', receiptNo: 'R1',
    encryptStatus: 'ENCRYPTED', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED',
    submitStatus: '已提交', dangerAttribution: null, decryptedAt: new Date('2026-07-01T02:00:00Z'),
  };

  it('会场交流全量入包：私聊解析公司名 + version 2 + fingerprint 覆盖新段', async () => {
    const prisma = makePrismaMock();
    const svc = await buildService(prisma);
    prisma.bidProject.findUnique.mockResolvedValue(OPENING_PROJECT);
    prisma.bidOpeningSession.findUnique.mockResolvedValue(SESSION);
    prisma.__tx.bidOpeningSession.findUnique.mockResolvedValue(SESSION);
    prisma.__tx.fileAsset.upsert.mockResolvedValue({ id: 'asset_1', key: 'bid-opening-handover/p1.json' });
    prisma.__tx.bidOpeningSession.update.mockResolvedValue({ ...SESSION, status: '开标完成', handoverAt: new Date(), handoverAssetId: 'asset_1' });
    prisma.__tx.bidProject.findUnique.mockResolvedValue(OPENING_PROJECT);
    prisma.bidSupplier.findMany.mockResolvedValue([TERMINAL_SUPPLIER]);
    prisma.__tx.supplierBidSubmission.findMany.mockResolvedValue([{ supplierId: 's1', status: 'submitted' }]);
    prisma.openingHallMessage.findMany.mockResolvedValue([
      { roomType: 'PUBLIC', supplierId: null, senderName: '李主任', senderRole: 'HOST', type: 'TEXT', content: '现在开始解密', fileAssetId: null, createdAt: new Date('2026-07-01T01:00:00Z') },
      { roomType: 'PRIVATE', supplierId: 's1', senderName: '李主任', senderRole: 'HOST', type: 'TEXT', content: '请确认唱标', fileAssetId: null, createdAt: new Date('2026-07-01T02:30:00Z') },
    ]);

    await svc.completeOpening('p1', 'user1');

    const storage = (svc as any).storage as { upload: jest.Mock };
    const pkg = JSON.parse((storage.upload.mock.calls[0][1] as Buffer).toString('utf8'));
    expect(pkg.packageVersion).toBe(2);
    expect(pkg.hallMessages).toHaveLength(2);
    expect(pkg.hallMessages[0]).toMatchObject({ room: 'PUBLIC', supplierName: null, content: '现在开始解密' });
    expect(pkg.hallMessages[1]).toMatchObject({ room: 'PRIVATE', supplierName: '甲公司', content: '请确认唱标' });
    // fingerprint 自洽：body（去 fingerprint）重算 sha256 应相等——新段已入指纹覆盖
    const crypto = require('node:crypto');
    const { fingerprint, ...body } = pkg;
    expect(crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex')).toBe(fingerprint);
  });

  it('无会场消息时 hallMessages 不输出（保持包紧凑），version 仍为 2', async () => {
    const prisma = makePrismaMock();
    const svc = await buildService(prisma);
    prisma.bidProject.findUnique.mockResolvedValue(OPENING_PROJECT);
    prisma.bidOpeningSession.findUnique.mockResolvedValue(SESSION);
    prisma.__tx.bidOpeningSession.findUnique.mockResolvedValue(SESSION);
    prisma.__tx.fileAsset.upsert.mockResolvedValue({ id: 'asset_1', key: 'bid-opening-handover/p1.json' });
    prisma.__tx.bidOpeningSession.update.mockResolvedValue({ ...SESSION, status: '开标完成', handoverAt: new Date(), handoverAssetId: 'asset_1' });
    prisma.__tx.bidProject.findUnique.mockResolvedValue(OPENING_PROJECT);

    await svc.completeOpening('p1', 'user1');

    const storage = (svc as any).storage as { upload: jest.Mock };
    const pkg = JSON.parse((storage.upload.mock.calls[0][1] as Buffer).toString('utf8'));
    expect(pkg.packageVersion).toBe(2);
    expect('hallMessages' in pkg).toBe(false);
  });

  // ── 2026-10-09 串号修复：移交通知只发项目创建人（不再按 leader/staff 全平台广播）──
  // 背景：sendToRole 无公司过滤，多公司账号上线后设计公司项目的移交通知串到建设/投资公司账号；
  // 且 :3005 /projects 个人隔离，非创建人收到通知也打不开链接。口径（用户裁定）：
  // 只发创建人（=宿主 PMI.createdById），解析失败不发送。
  async function setupNormalHandover(prisma: any, project: any = OPENING_PROJECT) {
    prisma.bidProject.findUnique.mockResolvedValue(project);
    prisma.bidOpeningSession.findUnique.mockResolvedValue(SESSION);
    prisma.__tx.bidOpeningSession.findUnique.mockResolvedValue(SESSION);
    prisma.__tx.fileAsset.upsert.mockResolvedValue({ id: 'asset_1', key: 'bid-opening-handover/p1.json' });
    prisma.__tx.bidOpeningSession.update.mockResolvedValue({ ...SESSION, status: '开标完成', handoverAt: new Date(), handoverAssetId: 'asset_1' });
    prisma.__tx.bidProject.findUnique.mockResolvedValue(project);
  }

  it('BID_OPENING_HANDED_OVER 只发项目创建人，不再按 leader/staff 全平台广播', async () => {
    const prisma = makePrismaMock();
    const svc = await buildService(prisma);
    await setupNormalHandover(prisma);
    prisma.projectManagementItem.findUnique.mockResolvedValue({ createdById: 'creator-1', createdBy: { isActive: true } });

    await svc.completeOpening('p1', 'user1');

    const notification = (svc as any).notificationService;
    expect(notification.sendToRole).not.toHaveBeenCalled();
    expect(notification.sendToUser).toHaveBeenCalledTimes(1);
    expect(notification.sendToUser).toHaveBeenCalledWith('creator-1', ['in_app'], expect.objectContaining({ type: 'BID_OPENING_HANDED_OVER' }));
  });

  it('创建人已停用（isActive=false）→ 不发送（同 sendToRole 原 isActive 过滤口径，防死信）', async () => {
    const prisma = makePrismaMock();
    const svc = await buildService(prisma);
    await setupNormalHandover(prisma);
    prisma.projectManagementItem.findUnique.mockResolvedValue({ createdById: 'creator-1', createdBy: { isActive: false } });

    await svc.completeOpening('p1', 'user1');

    const notification = (svc as any).notificationService;
    expect(notification.sendToRole).not.toHaveBeenCalled();
    expect(notification.sendToUser).not.toHaveBeenCalled();
  });

  it('创建人不可解析（宿主 PMI 无 createdById）→ 不发送（不回退广播）', async () => {
    const prisma = makePrismaMock();
    const svc = await buildService(prisma);
    await setupNormalHandover(prisma);
    prisma.projectManagementItem.findUnique.mockResolvedValue({ createdById: null });

    await svc.completeOpening('p1', 'user1');

    const notification = (svc as any).notificationService;
    expect(notification.sendToRole).not.toHaveBeenCalled();
    expect(notification.sendToUser).not.toHaveBeenCalled();
  });

  it('无宿主 PMI（projectManagementItemId=null）→ 不发送', async () => {
    const prisma = makePrismaMock();
    const svc = await buildService(prisma);
    await setupNormalHandover(prisma, { ...OPENING_PROJECT, projectManagementItemId: null });

    await svc.completeOpening('p1', 'user1');

    const notification = (svc as any).notificationService;
    expect(notification.sendToRole).not.toHaveBeenCalled();
    expect(notification.sendToUser).not.toHaveBeenCalled();
  });

  it('附加唱标项配置与开标记录 customFields 随开标文件包入包并受指纹覆盖', async () => {
    const prisma = makePrismaMock();
    const svc = await buildService(prisma);
    const customConfig = {
      fields: [
        ...DEFAULT_OPENING_FIELDS,
        { key: 'projectManager', label: '项目经理', type: 'text' as const, required: true },
      ],
    };
    await setupNormalHandover(prisma, { ...OPENING_PROJECT, openingFieldConfig: customConfig });
    prisma.bidSupplier.findMany.mockResolvedValue([TERMINAL_SUPPLIER]);
    prisma.__tx.supplierBidSubmission.findMany.mockResolvedValue([{ supplierId: 's1', status: 'submitted' }]);
    prisma.bidOpeningRecord.findMany.mockResolvedValue([
      {
        bidSupplierId: 'bs1',
        supplierName: '甲公司',
        amount: '120',
        amountUnit: '万元',
        period: '120天',
        qualityTarget: '合格',
        bondStatus: '已缴纳',
        confirmStatus: 'CONFIRMED',
        confirmSignature: null,
        confirmSignedAt: null,
        customFields: { projectManager: '张三' },
        objectionReason: null,
        handleResult: null,
      },
    ]);

    await svc.completeOpening('p1', 'user1');

    // 验证 buildHandoverPackage 查询了 openingFieldConfig 与 customFields
    expect(prisma.bidProject.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ openingFieldConfig: true }),
    }));
    expect(prisma.bidOpeningRecord.findMany).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ customFields: true }),
    }));

    const storage = (svc as any).storage as { upload: jest.Mock };
    const pkg = JSON.parse((storage.upload.mock.calls[0][1] as Buffer).toString('utf8'));
    expect(pkg.openingFieldConfig).toEqual(customConfig);
    expect(pkg.openingRecords[0].customFields).toEqual({ projectManager: '张三' });
    const crypto = require('node:crypto');
    const { fingerprint, ...body } = pkg;
    expect(crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex')).toBe(fingerprint);
  });
});
