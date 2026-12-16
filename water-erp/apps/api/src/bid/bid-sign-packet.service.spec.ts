import { Prisma } from '@prisma/client';

import * as crypto from 'crypto';
import JSZip = require('jszip');
import { BidSignPacketService } from './bid-sign-packet.service';
import { PrismaService } from '../prisma/prisma.service';
import { assertSignGateClosed } from './bid-state';

const prisma = {
  $queryRaw: jest.fn().mockResolvedValue([]), // lockAndReassertStage 首步 FOR UPDATE（缺失则事务用例 TypeError）
  bidProject: { findUnique: jest.fn() },
  bidSignPacket: { findUnique: jest.fn(), update: jest.fn(), upsert: jest.fn() },
  bidExpert: { findFirst: jest.fn(), updateMany: jest.fn(), findMany: jest.fn(), count: jest.fn() },
  bidEvaluationResult: { count: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
  bidSupervisionLog: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue([]) },
  auditLog: { create: jest.fn().mockResolvedValue({}) },
  // 2026-09-18 完整性扩展 v2：回流包新增 delegate（备忘/条款裁定/AI 分析），findUnique/findMany 必须回值
  expertMemo: { findMany: jest.fn().mockResolvedValue([]) },
  bidRequirementReview: { findMany: jest.fn().mockResolvedValue([]) },
  aiBidAnalysisTask: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
  aiBidReport: { findMany: jest.fn().mockResolvedValue([]) },
  fileAsset: { create: jest.fn(), upsert: jest.fn(), findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn() },
  bidOpeningSession: { findFirst: jest.fn().mockResolvedValue(null) },
  // buildSnapshot 的 12 个 delegate：findMany 必须回数组（快照代码直接 .map/断言）
  bidOpeningRecord: { findMany: jest.fn().mockResolvedValue([]) },
  bidSupplier: { findMany: jest.fn().mockResolvedValue([]) },
  supplierBidSubmission: { findMany: jest.fn().mockResolvedValue([]) }, // 唱标金额单位解析（opening-amount-unit.util）
  bidInvalidBid: { findMany: jest.fn().mockResolvedValue([]) },
  bidScoreItem: { findMany: jest.fn().mockResolvedValue([]) },
  bidScoreRecord: { findMany: jest.fn().mockResolvedValue([]) },
  bidScoreRecordHistory: { findMany: jest.fn().mockResolvedValue([]) },
  bidScorePointDecision: { findMany: jest.fn().mockResolvedValue([]) },
  bidScoreReview: { findMany: jest.fn().mockResolvedValue([]) },
  expertDispute: { findMany: jest.fn().mockResolvedValue([]) },
  bidClarification: { findMany: jest.fn().mockResolvedValue([]) },
  bidMotion: { findMany: jest.fn().mockResolvedValue([]) },
  $transaction: jest.fn(async (fn: any) => fn(prisma)),
};

const projectId = 'p1';
const expertId = 'e1';

function makeService(): BidSignPacketService {
  return new BidSignPacketService(
    prisma as unknown as PrismaService,
    { upload: jest.fn(), download: jest.fn().mockResolvedValue(Buffer.from('file-bytes')) } as any, // storage：Task 3/4 用 upload；#115 证据包用 download
    { generateDocument: jest.fn() } as any, // docx：Task 3 才用到
    { buildEvaluationPackage: jest.fn() } as any, // evalResults（handover 用例挂 buildEvaluationPackage mock；空对象会 TypeError）
  );
}

/** 事务/尾部 getStatus 共用底座：进入事务的用例必须先调（lockAndReassertStage 走 $queryRaw + bidProject.findUnique，
 *  未 mock 会 TypeError/NOT_FOUND）；getStatus 尾部 findMany 必须回数组否则 .map 崩。
 *  packet 用全字段（尾部组装走 generatedAt.toISOString 等）；各用例在其上覆盖单个 mock。 */
function baseArrange() {
  (prisma.bidProject.findUnique as jest.Mock).mockResolvedValue({ id: projectId, stage: 'EVALUATING', name: '测试项目' });
  (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue({
    id: 'pk1', projectId, sha256: 'sha-a', generatedAt: new Date(), fileAssetId: 'fa1',
    signPageScanFileId: null, closedAt: null, handoverFileAssetId: null, handoverSha256: null,
  });
  (prisma.bidExpert.findMany as jest.Mock).mockResolvedValue([]);
  (prisma.bidEvaluationResult.count as jest.Mock).mockResolvedValue(0);
}

describe('BidSignPacketService.register（§43 语义）', () => {
  beforeEach(() => jest.clearAllMocks());

  it('REFUSED_DISSENT 未填不同意见 → 400 SIGN_DISSENT_REQUIRED', async () => {
    baseArrange(); // 走到 dissent 检查前需要 packet + expert 都命中
    (prisma.bidExpert.findFirst as jest.Mock).mockResolvedValue({ id: expertId, projectId, expertRole: '正选', expertName: '张三' });
    const svc = makeService();
    await expect(
      svc.register(projectId, expertId, { status: 'REFUSED_DISSENT' }, 'u1'),
    ).rejects.toMatchObject({ response: { code: 'SIGN_DISSENT_REQUIRED' } });
  });

  it('拒绝且未陈述理由 → DEEMED_AGREED 清空不同意见并登记', async () => {
    baseArrange(); // packet 已含 closedAt:null 全字段；覆盖进入事务 + getStatus 尾部
    (prisma.bidExpert.findFirst as jest.Mock).mockResolvedValue({ id: expertId, projectId, expertRole: '正选', expertName: '张三' });
    (prisma.bidExpert.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    (prisma.bidExpert.count as jest.Mock).mockResolvedValue(1); // 还剩 1 名 PENDING → 不闭环

    const svc = makeService();
    await svc.register(projectId, expertId, { status: 'DEEMED_AGREED', dissentingOpinion: '不该出现的意见' }, 'u1');

    expect(prisma.bidExpert.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: expertId, projectId, signStatus: 'PENDING' },
        data: expect.objectContaining({
          signStatus: 'DEEMED_AGREED',
          dissentingOpinion: null,
          dissentingReason: null,
          signRegisteredBy: 'u1',
        }),
      }),
    );
    expect(prisma.bidSignPacket.update).not.toHaveBeenCalled(); // 未闭环
  });

  it('最后一名正选登记成功 → 自动闭环 packet.closedAt', async () => {
    baseArrange();
    (prisma.bidExpert.findFirst as jest.Mock).mockResolvedValue({ id: expertId, projectId, expertRole: '正选', expertName: '张三' });
    (prisma.bidExpert.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    (prisma.bidExpert.count as jest.Mock).mockResolvedValue(0); // 无 PENDING → 闭环

    const svc = makeService();
    await svc.register(projectId, expertId, { status: 'SIGNED' }, 'u1');

    expect(prisma.bidSignPacket.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { projectId }, data: expect.objectContaining({ closedById: 'u1' }) }),
    );
    expect(prisma.bidSupervisionLog.create).toHaveBeenCalled();
  });

  it('已闭环 → 409 SIGN_PACKET_CLOSED', async () => {
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue({ projectId, closedAt: new Date() });
    const svc = makeService();
    await expect(svc.register(projectId, expertId, { status: 'SIGNED' }, 'u1'))
      .rejects.toMatchObject({ response: { code: 'SIGN_PACKET_CLOSED' } });
  });

  it('并发重登 → updateMany count=0 → 409 SIGN_ALREADY_REGISTERED', async () => {
    baseArrange(); // SIGN_ALREADY_REGISTERED 在事务内抛出 → 必须铺好 $queryRaw + findUnique
    (prisma.bidExpert.findFirst as jest.Mock).mockResolvedValue({ id: expertId, projectId, expertRole: '正选', expertName: '张三' });
    (prisma.bidExpert.updateMany as jest.Mock).mockResolvedValue({ count: 0 });
    const svc = makeService();
    await expect(svc.register(projectId, expertId, { status: 'SIGNED' }, 'u1'))
      .rejects.toMatchObject({ response: { code: 'SIGN_ALREADY_REGISTERED' } });
  });

  it('候补专家登记 → 400 SIGN_EXPERT_NOT_FORMAL', async () => {
    baseArrange();
    (prisma.bidExpert.findFirst as jest.Mock).mockResolvedValue({ id: expertId, projectId, expertRole: '候补' });
    const svc = makeService();
    await expect(svc.register(projectId, expertId, { status: 'SIGNED' }, 'u1'))
      .rejects.toMatchObject({ response: { code: 'SIGN_EXPERT_NOT_FORMAL' } });
  });

  it('专家不属于项目 → 400 EXPERT_NOT_IN_PROJECT', async () => {
    baseArrange();
    (prisma.bidExpert.findFirst as jest.Mock).mockResolvedValue(null);
    const svc = makeService();
    await expect(svc.register(projectId, expertId, { status: 'SIGNED' }, 'u1'))
      .rejects.toMatchObject({ response: { code: 'EXPERT_NOT_IN_PROJECT' } });
  });

  it('签字包未生成 → 409 SIGN_PACKET_NOT_GENERATED', async () => {
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue(null);
    const svc = makeService();
    await expect(svc.register(projectId, expertId, { status: 'SIGNED' }, 'u1'))
      .rejects.toMatchObject({ response: { code: 'SIGN_PACKET_NOT_GENERATED' } });
  });
});

describe('BidSignPacketService.generate', () => {
  const projectId = 'p1';
  const fileAssetId = 'fa1';

  beforeEach(() => jest.clearAllMocks());

  // F6（递延收口）：污染复位挪 afterEach——原复位在 N15 用例尾部，断言先红则泄漏外溢
  //（clearAllMocks 不复位 mockResolvedValue 实现，generateHandover describe 不自设
  // bidMotion/expertDispute/bidSupervisionLog.findMany 时读到本 describe 的残留即炸）
  afterEach(() => {
    (prisma.bidMotion.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.expertDispute.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.bidSupervisionLog.findMany as jest.Mock).mockResolvedValue([]);
  });

  it('stage 非 EVALUATING → 409', async () => {
    (prisma.bidProject.findUnique as jest.Mock).mockResolvedValue({ id: projectId, stage: 'OPENING' });
    const svc = makeService();
    await expect(svc.generate(projectId, 'u1')).rejects.toMatchObject({ response: { code: 'SIGN_PACKET_STAGE_REQUIRED' } });
  });

  it('未生成评标结果 → 409 SIGN_PACKET_RESULTS_MISSING', async () => {
    (prisma.bidProject.findUnique as jest.Mock).mockResolvedValue({ id: projectId, stage: 'EVALUATING', name: 'p', projectCode: 'c' });
    (prisma.bidEvaluationResult.count as jest.Mock).mockResolvedValue(0);
    const svc = makeService();
    await expect(svc.generate(projectId, 'u1')).rejects.toMatchObject({ response: { code: 'SIGN_PACKET_RESULTS_MISSING' } });
  });

  it('已闭环 → 409 SIGN_PACKET_CLOSED（锁定：重生成会使回流包指纹与归档哈希链失效）', async () => {
    (prisma.bidProject.findUnique as jest.Mock).mockResolvedValue({ id: projectId, stage: 'EVALUATING', name: 'p', projectCode: 'c' });
    (prisma.bidEvaluationResult.count as jest.Mock).mockResolvedValue(2);
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue({ projectId, closedAt: new Date() });
    const svc = makeService();
    await expect(svc.generate(projectId, 'u1')).rejects.toMatchObject({ response: { code: 'SIGN_PACKET_CLOSED' } });
  });

  it('生成成功：上传 MinIO、建 FileAsset、upsert 包并重置全员 PENDING（重生成语义）', async () => {
    (prisma.bidProject.findUnique as jest.Mock).mockResolvedValue({ id: projectId, stage: 'EVALUATING', name: 'p', projectCode: 'c' });
    (prisma.bidEvaluationResult.count as jest.Mock).mockResolvedValue(2);
    // 前序「已闭环」用例的实现会残留（clearAllMocks 不清 mock 实现）→ 显式复位为未生成
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue(null);
    const svc = makeService();
    (svc as any).docxService.generateDocument.mockResolvedValue(Buffer.from('fake-docx'));
    (svc as any).storage.upload.mockResolvedValue(undefined);
    (prisma.bidExpert.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.fileAsset.upsert as jest.Mock).mockResolvedValue({ id: fileAssetId });
    (prisma.bidSignPacket.upsert as jest.Mock).mockResolvedValue({ id: 'sp1', projectId, fileAssetId });
    (prisma.bidExpert.updateMany as jest.Mock).mockResolvedValue({ count: 0 });

    await svc.generate(projectId, 'u1');

    expect((svc as any).storage.upload).toHaveBeenCalledWith(
      expect.stringContaining(`bid-sign-packet/${projectId}`),
      expect.any(Buffer),
      expect.any(String),
    );
    expect(prisma.bidExpert.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { projectId, expertRole: '正选' },
        data: expect.objectContaining({ signStatus: 'PENDING', signScanFileId: null, esignature: Prisma.DbNull, esignatureAt: null }),
      }),
    );
  });

  it('生成签字包时转换等槽 30 秒（普通上传是 5 秒）：现场打印签字包不被并行的 Word 上传挤成 DOCX', async () => {
    (prisma.bidProject.findUnique as jest.Mock).mockResolvedValue({ id: projectId, stage: 'EVALUATING', name: 'p', projectCode: 'c' });
    (prisma.bidEvaluationResult.count as jest.Mock).mockResolvedValue(2);
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue(null);
    const svc = makeService();
    (svc as any).docxService.generateDocument.mockResolvedValue(Buffer.from('fake-docx'));
    (svc as any).storage.upload.mockResolvedValue(undefined);
    (prisma.bidExpert.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.fileAsset.upsert as jest.Mock).mockResolvedValue({ id: fileAssetId });
    (prisma.bidSignPacket.upsert as jest.Mock).mockResolvedValue({ id: 'sp1', projectId, fileAssetId });
    (prisma.bidExpert.updateMany as jest.Mock).mockResolvedValue({ count: 0 });
    const util = require('../common/office-to-pdf.util');
    const convertSpy = jest.spyOn(util, 'convertOfficeToPdf').mockResolvedValue({
      buffer: Buffer.from('%PDF-1.4'), fileName: '评标签字包.pdf', mimeType: 'application/pdf',
    });
    try {
      await svc.generate(projectId, 'u1');
      expect(convertSpy).toHaveBeenCalledWith(
        expect.anything(), expect.anything(), expect.anything(), { slotWaitMs: 30_000 },
      );
      // 拿到的是 PDF：存的是 .pdf，不是降级的 DOCX
      expect((svc as any).storage.upload).toHaveBeenCalledWith(
        `bid-sign-packet/${projectId}.pdf`, expect.any(Buffer), 'application/pdf',
      );
    } finally { convertSpy.mockRestore(); }
  });

  it('N15/N16/N17：快照补三列——动议 type+逐票 reason、异议 resolvedBy/At、专家替换监督日志入 verifyEvents', async () => {
    (prisma.bidProject.findUnique as jest.Mock).mockResolvedValue({ id: projectId, stage: 'EVALUATING', name: 'p', projectCode: 'c' });
    (prisma.bidEvaluationResult.count as jest.Mock).mockResolvedValue(2);
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue(null);
    const svc = makeService();
    (svc as any).docxService.generateDocument.mockResolvedValue(Buffer.from('fake-docx'));
    (svc as any).storage.upload.mockResolvedValue(undefined);
    (prisma.bidMotion.findMany as jest.Mock).mockResolvedValue([
      { id: 'm1', type: 'invalid_bid', title: '废标动议', description: '', status: 'closed', result: 'approved',
        votes: [{ expertId: 'e1', vote: 'approve', reason: '证据不足' }] },
    ]);
    (prisma.expertDispute.findMany as jest.Mock).mockResolvedValue([
      { expertName: '王工', type: '程序', title: 't', content: 'c', status: 'resolved', response: '采纳，商务分按复核后分数重算',
        createdAt: new Date('2026-11-01T00:00:00Z'), resolvedBy: '主持人甲', resolvedAt: new Date('2026-11-02T00:00:00Z') },
    ]);
    (prisma.bidSupervisionLog.findMany as jest.Mock).mockResolvedValue([
      { time: new Date('2026-11-01T00:00:00Z'), action: '专家替换', target: '张三 → 李四', result: '正选换出/候补递补' },
    ]);
    (prisma.bidExpert.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.fileAsset.upsert as jest.Mock).mockResolvedValue({ id: fileAssetId });
    (prisma.bidSignPacket.upsert as jest.Mock).mockResolvedValue({ id: 'sp1', projectId, fileAssetId });
    (prisma.bidExpert.updateMany as jest.Mock).mockResolvedValue({ count: 0 });

    await svc.generate(projectId, 'u1');

    const snap = (svc as any).docxService.generateDocument.mock.calls[0][0];
    // N15：动议快照补 type 与逐票 reason
    expect(snap.motions[0].type).toBe('invalid_bid');
    expect(snap.motions[0].votes[0].reason).toBe('证据不足');
    // N17：异议快照补 resolvedBy/resolvedAt
    expect(snap.disputes[0].resolvedBy).toBe('主持人甲');
    expect(snap.disputes[0].resolvedAt).toContain('2026-11-02');
    // N16：专家替换监督日志入核验事件（verifyEvents 过滤器须含 action='专家替换'）
    expect(snap.verifyEvents.some((v: any) => v.action === '专家替换' && v.target === '张三 → 李四')).toBe(true);

  });

  it('P1-17：重复 generate（重生成）走 fileAsset.upsert 不撞 key 唯一约束（非幂等 500 修复）', async () => {
    (prisma.bidProject.findUnique as jest.Mock).mockResolvedValue({ id: projectId, stage: 'EVALUATING', name: 'p', projectCode: 'c' });
    (prisma.bidEvaluationResult.count as jest.Mock).mockResolvedValue(2);
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue(null);
    const svc = makeService();
    (svc as any).docxService.generateDocument.mockResolvedValue(Buffer.from('fake-docx'));
    (svc as any).storage.upload.mockResolvedValue(undefined);
    (prisma.bidExpert.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.fileAsset.upsert as jest.Mock).mockResolvedValue({ id: fileAssetId });
    (prisma.bidSignPacket.upsert as jest.Mock).mockResolvedValue({ id: 'sp1', projectId, fileAssetId });
    (prisma.bidExpert.updateMany as jest.Mock).mockResolvedValue({ count: 0 });

    await svc.generate(projectId, 'u1');

    // 同 key 覆盖 MinIO 后 upsert FileAsset（旧实现 create 撞 key @unique → P2002 → 500）
    expect(prisma.fileAsset.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { key: expect.stringContaining(`bid-sign-packet/${projectId}`) },
      create: expect.objectContaining({ key: expect.stringContaining(`bid-sign-packet/${projectId}`), category: 'bid_sign_packet' }),
      update: expect.objectContaining({ sha256: expect.any(String) }),
    }));
    expect(prisma.fileAsset.create).not.toHaveBeenCalled();
  });
});

describe('BidSignPacketService 扫描上传', () => {
  beforeEach(() => jest.clearAllMocks());

  it('mimetype 非 jpg/png/pdf → 400 SIGN_SCAN_TYPE_INVALID', async () => {
    baseArrange(); // assertScanUploadable 先查 packet（未 mock 会先抛 SIGN_PACKET_NOT_GENERATED）
    const svc = makeService();
    await expect(
      svc.uploadExpertScan(projectId, expertId, { buffer: Buffer.from('x'), mimetype: 'text/plain', originalname: 'a.txt' }, 'u1'),
    ).rejects.toMatchObject({ response: { code: 'SIGN_SCAN_TYPE_INVALID' } });
  });

  it('闭环后上传 → 409 SIGN_PACKET_CLOSED', async () => {
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue({ projectId, closedAt: new Date() });
    const svc = makeService();
    await expect(
      svc.uploadSignaturePageScan(projectId, { buffer: Buffer.from('x'), mimetype: 'image/png', originalname: 'a.png' }, 'u1'),
    ).rejects.toMatchObject({ response: { code: 'SIGN_PACKET_CLOSED' } });
  });

  it('专家扫描上传成功：MinIO + FileAsset(expert_sign_scan) + signScanFileId 落库', async () => {
    baseArrange(); // 尾部 getStatus 需 findUnique 全字段 packet + findMany 回数组；事务内 lockAndReassertStage 走 $queryRaw
    (prisma.bidExpert.findFirst as jest.Mock).mockResolvedValue({ id: expertId, projectId, expertRole: '正选' });
    (prisma.fileAsset.upsert as jest.Mock).mockResolvedValue({ id: 'fa9' });
    (prisma.bidExpert.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    const svc = makeService();
    (svc as any).storage.upload.mockResolvedValue(undefined);

    await svc.uploadExpertScan(projectId, expertId, { buffer: Buffer.from('x'), mimetype: 'image/png', originalname: '签.png' }, 'u1');

    expect((svc as any).storage.upload).toHaveBeenCalledWith(
      expect.stringContaining(`bid-sign-packet/${projectId}/expert-${expertId}`),
      expect.any(Buffer),
      'image/png',
    );
    expect(prisma.fileAsset.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: expect.objectContaining({ category: 'expert_sign_scan' }) }),
    );
    expect(prisma.bidExpert.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: expertId, projectId }, data: { signScanFileId: 'fa9' } }),
    );
  });

  it('N2：storeScan 同 key 重传走 upsert（create 撞 @unique 的 P2002→500 已除）', async () => {
    baseArrange(); // assertScanUploadable 查 packet + 事务 lockAndReassertStage + 尾部 getStatus
    (prisma.bidExpert.findFirst as jest.Mock).mockResolvedValue({ id: expertId, projectId, expertRole: '正选' });
    (prisma.bidExpert.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    (prisma.fileAsset.upsert as jest.Mock).mockResolvedValue({ id: 'asset-1' });
    const svc = makeService();
    (svc as any).storage.upload.mockResolvedValue(undefined);

    await svc.uploadExpertScan(projectId, expertId, { buffer: Buffer.from('x'), mimetype: 'image/jpeg', originalname: 'a.jpg' }, 'host-1');

    // 同 key 重传：MinIO 已覆盖，FileAsset 须 upsert 更新行（旧实现 create 撞 key @unique → P2002 → 500）
    expect(prisma.fileAsset.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { key: 'bid-sign-packet/p1/expert-e1.jpg' } }),
    );
    expect(prisma.fileAsset.create).not.toHaveBeenCalled();
  });

  it('主报告签字页扫描 → packet.signPageScanFileId 落库', async () => {
    baseArrange(); // 尾部 getStatus 需全字段 packet + findMany 回数组
    (prisma.fileAsset.upsert as jest.Mock).mockResolvedValue({ id: 'fa10' });
    const svc = makeService();
    (svc as any).storage.upload.mockResolvedValue(undefined);

    await svc.uploadSignaturePageScan(projectId, { buffer: Buffer.from('x'), mimetype: 'application/pdf', originalname: '签字页.pdf' }, 'u1');

    expect(prisma.fileAsset.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: expect.objectContaining({ category: 'sign_packet_signature_page' }) }),
    );
    expect(prisma.bidSignPacket.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { projectId }, data: { signPageScanFileId: 'fa10' } }),
    );
  });
});

describe('BidSignPacketService.generateHandover', () => {
  const projectId = 'p1';

  beforeEach(() => jest.clearAllMocks());

  it('未闭环 → 409 SIGN_HANDOVER_NOT_CLOSED', async () => {
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue({ projectId, closedAt: null });
    const svc = makeService();
    await expect(svc.generateHandover(projectId, 'u1'))
      .rejects.toMatchObject({ response: { code: 'SIGN_HANDOVER_NOT_CLOSED' } });
  });

  it('已闭环：上传 JSON 回流包并落 handoverFileAssetId（幂等——已有则直接返回）', async () => {
    baseArrange(); // 尾部 getStatus 需要；snapshot 里 bidProject.findUnique 也会走
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue({
      id: 'pk1', projectId, sha256: 'sha-a', generatedAt: new Date(), fileAssetId: 'fa1',
      signPageScanFileId: null, closedAt: new Date(), handoverFileAssetId: null, handoverSha256: null,
    }); // 全字段（尾部组装走 generatedAt.toISOString 等），仅 closedAt 改为已闭环
    const svc = makeService();
    (svc as any).storage.upload.mockResolvedValue(undefined);
    (prisma.fileAsset.upsert as jest.Mock).mockResolvedValue({ id: 'fa99' });
    (prisma.bidSignPacket.update as jest.Mock).mockResolvedValue({});
    // 快照 delegate（expertDispute/bidMotion/bidClarification/bidExpert.findMany）由 fake 常量 + baseArrange 回 []，无需再 mock
    // buildEvaluationPackage 由注入的 BidEvaluationResultsService 提供——spec 挂 mock
    (svc as any).evalResults.buildEvaluationPackage.mockResolvedValue({ packageType: 'BID_EVALUATION_HANDOVER', fingerprint: 'x' });

    await svc.generateHandover(projectId, 'u1');

    expect((svc as any).storage.upload).toHaveBeenCalledWith(
      expect.stringContaining(`bid-sign-handover/${projectId}.json`),
      expect.any(Buffer),
      'application/json',
    );
    expect(prisma.fileAsset.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: expect.objectContaining({ category: 'bid_evaluation_sign_handover' }) }),
    );
    expect(prisma.bidSignPacket.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { projectId }, data: expect.objectContaining({ handoverFileAssetId: 'fa99' }) }),
    );
  });

  it('N14：generateHandover 回流包 fileAsset 走 upsert（幂等守卫外的防御性同 key 覆盖）', async () => {
    baseArrange(); // 尾部 getStatus 需要；snapshot 里 bidProject.findUnique 也会走
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue({
      id: 'pk1', projectId, sha256: 'sha-a', generatedAt: new Date(), fileAssetId: 'fa1',
      signPageScanFileId: null, closedAt: new Date(), handoverFileAssetId: null, handoverSha256: null,
    });
    const svc = makeService();
    (svc as any).storage.upload.mockResolvedValue(undefined);
    (prisma.fileAsset.upsert as jest.Mock).mockResolvedValue({ id: 'fa98' });
    (prisma.bidSignPacket.update as jest.Mock).mockResolvedValue({});
    (svc as any).evalResults.buildEvaluationPackage.mockResolvedValue({ packageType: 'BID_EVALUATION_HANDOVER', fingerprint: 'x' });

    await svc.generateHandover(projectId, 'u1');

    // 回流包同 key 覆盖 MinIO；FileAsset upsert 使 DB 指纹与内容恒一致（与 N2/N3 同款，P1-17 同构）
    expect(prisma.fileAsset.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { key: `bid-sign-handover/${projectId}.json` },
        update: expect.objectContaining({ sha256: expect.any(String) }),
      }),
    );
    expect(prisma.fileAsset.create).not.toHaveBeenCalled();
  });

  it('A-152：回流包 expertSignStatuses 携带电子签名剥壳摘要（无签则 null）', async () => {
    baseArrange();
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue({
      id: 'pk1', projectId, sha256: 'sha-a', generatedAt: new Date(), fileAssetId: 'fa1',
      signPageScanFileId: null, closedAt: new Date(), handoverFileAssetId: null, handoverSha256: null,
    });
    (prisma.bidExpert.findMany as jest.Mock).mockResolvedValue([
      { expertName: '王建国', expertRole: '正选', signStatus: 'SIGNED', signStatusAt: new Date(), signScanFileId: null,
        dissentingOpinion: null, dissentingReason: null,
        esignature: { v: 1, payload: 'p'.repeat(64), signature: 's'.repeat(128), algorithm: 'SM2/SM3', certSn: 'SN-001', verifiedAt: '2026-09-02T08:05:00Z' },
        esignatureAt: new Date('2026-09-02T08:05:00Z') },
      { expertName: '李四', expertRole: '正选', signStatus: 'SIGNED', signStatusAt: new Date(), signScanFileId: 'fa-scan',
        dissentingOpinion: null, dissentingReason: null, esignature: null, esignatureAt: null },
    ]);
    const svc = makeService();
    (svc as any).storage.upload.mockResolvedValue(undefined);
    (prisma.fileAsset.upsert as jest.Mock).mockResolvedValue({ id: 'fa97' });
    (svc as any).evalResults.buildEvaluationPackage.mockResolvedValue({});

    await svc.generateHandover(projectId, 'u1');

    const uploaded = (svc as any).storage.upload.mock.calls[0][1] as Buffer;
    const body = JSON.parse(uploaded.toString('utf8'));
    expect(body.expertSignStatuses[0]).toMatchObject({
      expertName: '王建国',
      esignature: { algorithm: 'SM2/SM3', certSn: 'SN-001', verifiedAt: '2026-09-02T08:05:00Z' },
      esignatureAt: '2026-09-02T08:05:00.000Z',
    });
    expect((body.expertSignStatuses[0].esignature as any).payload).toBeUndefined(); // 剥壳：payload/签名值不入回流包
    expect((body.expertSignStatuses[0].esignature as any).signature).toBeUndefined();
    expect(body.expertSignStatuses[1]).toMatchObject({ expertName: '李四', esignature: null, esignatureAt: null });
  });

  it('A4：回流包携带 evaluationResults 排名+报价汇总（Number 归一，Decimal 字符串不入包）', async () => {
    baseArrange();
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue({
      id: 'pk1', projectId, sha256: 'sha-a', generatedAt: new Date(), fileAssetId: 'fa1',
      signPageScanFileId: null, closedAt: new Date(), handoverFileAssetId: null, handoverSha256: null,
    });
    (prisma.bidEvaluationResult.findMany as jest.Mock).mockResolvedValue([
      { supplierId: 's1', supplierName: '甲公司', totalScore: new Prisma.Decimal('288'), averageScore: new Prisma.Decimal('96'),
        rank: 1, recommended: true, disqualified: false, bidPrice: new Prisma.Decimal('1485000'), generatedAt: new Date('2026-09-04T02:00:00Z') },
      { supplierId: 's2', supplierName: '乙公司', totalScore: new Prisma.Decimal('238'), averageScore: new Prisma.Decimal('79.33'),
        rank: 2, recommended: false, disqualified: false, bidPrice: null, generatedAt: new Date('2026-09-04T02:00:00Z') },
    ]);
    const svc = makeService();
    await svc.generateHandover(projectId, 'u1');

    const uploaded = (svc as any).storage.upload.mock.calls[0][1] as Buffer;
    const body = JSON.parse(uploaded.toString('utf8'));
    expect(body.evaluationResults).toHaveLength(2);
    expect(body.evaluationResults[0]).toMatchObject({
      supplierName: '甲公司', rank: 1, recommended: true, disqualified: false,
      totalScore: 288, averageScore: 96, bidPrice: 1485000, // Number 归一（非字符串）
    });
    expect(body.evaluationResults[1]).toMatchObject({ supplierName: '乙公司', rank: 2, bidPrice: null });
  });

  it('2026-09-18 完整性扩展 v2：身份核验域/备忘/条款裁定/AI 分析/监督日志/澄清证据链/动议投票理由入包', async () => {
    baseArrange();
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue({
      id: 'pk1', projectId, sha256: 'sha-a', generatedAt: new Date(), fileAssetId: 'fa1',
      signPageScanFileId: null, closedAt: new Date(), handoverFileAssetId: null, handoverSha256: null,
    });
    (prisma.bidExpert.findMany as jest.Mock).mockResolvedValue([
      { id: 'e9', expertName: '刘苡池', expertRole: '正选', signStatus: 'SIGNED', signStatusAt: new Date('2026-09-17T10:00:00Z'), signScanFileId: null,
        dissentingOpinion: null, dissentingReason: null, esignature: null, esignatureAt: null,
        signedIn: true, signInIp: '10.1.1.5', signInMeta: { ip: '10.1.1.5', userAgent: 'iPad', timestamp: '2026-09-17T09:00:00.000Z', photoAssetId: 'fa-photo' },
        confidentialityAgreed: true, confidentialityAgreedAt: new Date('2026-09-17T09:05:00Z'),
        disciplineAgreed: true, disciplineAgreedAt: new Date('2026-09-17T09:06:00Z'),
        aiConsentConfirmed: true, aiConsentAt: new Date('2026-09-17T09:07:00Z'),
        avoidanceConfirmed: true, conflictedSupplierIds: ['s9'] },
    ]);
    (prisma.bidScoreItem.findMany as jest.Mock).mockResolvedValue([
      { id: 'si1', name: '商务评分', points: [{ id: 'sp1', name: '商务要点1' }] },
    ]);
    (prisma.expertMemo.findMany as jest.Mock).mockResolvedValue([
      { contentText: '工期承诺存疑', sourceDevice: 'tablet', createdAt: new Date('2026-09-17T11:00:00Z'),
        expert: { expertName: '刘苡池' }, supplier: { supplierName: '乙公司' }, scoreItemId: 'si1', scorePointId: 'sp1',
        inkFile: { id: 'fa-ink', key: 'uploads/2026-09-17/a.png', originalName: '批注.png', size: 1024, sha256: 'ink-sha' } },
    ]);
    (prisma.bidRequirementReview.findMany as jest.Mock).mockResolvedValue([
      { requirementId: 'req-7', category: 'technical', verdict: 'dispute', note: '响应与原文不符',
        createdAt: new Date('2026-09-17T11:30:00Z'), updatedAt: new Date('2026-09-17T11:30:00Z'),
        expert: { expertName: '刘苡池' }, bidderResult: { bidSupplier: { supplierName: '乙公司' } } },
    ]);
    (prisma.aiBidAnalysisTask.findUnique as jest.Mock).mockResolvedValue({
      status: 'COMPLETED', aiProvenance: { model: 'deepseek-v4-flash' },
      requirements: { qualificationRequirements: [{ id: 'req-7', content: '资质等级' }] },
      bidderResults: [
        { qualificationStatus: '通过', riskLevel: 'low', totalScore: new Prisma.Decimal('91.5'), starredResponse: { allMet: true },
          scoreItems: [{ scoreItemId: 'si1', score: 18 }], categoryTotals: null, strengths: ['实力强'], weaknesses: null,
          overallComment: '总体合规', deviationAnalysis: null, processedAt: new Date('2026-09-16T18:00:00Z'),
          bidSupplier: { supplierName: '乙公司' } },
      ],
      report: { summary: { total: 1 }, ranking: null, keyInfoComparison: null, priceAnalysis: null, concordanceSummary: null,
        strengthsWeaknesses: null, scoreItemsDetail: null, riskStats: { high: 0 }, highRiskDetails: null, fraudIndicators: null,
        reviewSuggestions: null, conclusion: '无重大风险', recommendation: null,
        generatedAt: new Date('2026-09-16T18:05:00Z'), docxFileId: 'fa-docx', pdfFileId: null },
    });
    (prisma.fileAsset.findMany as jest.Mock).mockResolvedValue([
      { id: 'fa-docx', key: 'reports/t1/ai-bid-analysis-report.docx', originalName: '投递文件分析报告.docx', size: 999, sha256: 'docx-sha' },
    ]);
    (prisma.bidSupervisionLog.findMany as jest.Mock).mockResolvedValue([
      { time: new Date('2026-09-17T09:05:00Z'), role: '评审专家', action: '签署协议', target: '刘苡池', result: '已签署：保密承诺', riskFlag: '无' },
    ]);
    (prisma.expertDispute.findMany as jest.Mock).mockResolvedValue([
      { id: 'd1', expertName: '刘苡池', type: 'scoring', title: '评分异议', content: '…', status: 'resolved', response: '…',
        resolvedBy: 'u2', resolvedAt: new Date('2026-09-17T12:00:00Z'), createdAt: new Date('2026-09-17T11:45:00Z') },
    ]);
    (prisma.bidMotion.findMany as jest.Mock).mockResolvedValue([
      { id: 'm1', type: 'dispute_resolution', title: '动议', description: '…', status: 'closed', result: 'approved',
        createdBy: 'u2', createdAt: new Date('2026-09-17T11:50:00Z'), closedAt: new Date('2026-09-17T12:00:00Z'),
        votes: [{ expertId: 'e9', vote: 'approve', reason: '同意', createdAt: new Date('2026-09-17T11:55:00Z') }] },
    ]);
    (prisma.bidClarification.findMany as jest.Mock).mockResolvedValue([
      { id: 'c1', type: 'clarification', question: '工期?', issuer: 'u2', supplierName: '乙公司', supplierId: 's9', status: '已回复', reply: '90天',
        replyChannel: 'online', replySignature: { v: 1, algorithm: 'SM2/SM3', certSn: 'SN-9' },
        replyAttachmentIds: [{ fileAssetId: 'fa-att', name: '复函.pdf', sha256: 'att-sha' }],
        replyByName: '乙公司', replyOfflineReason: null, aiSummary: '要点：90 天', fileAssetId: null, createdAt: new Date('2026-09-17T10:30:00Z') },
    ]);
    const svc = makeService();
    (prisma.fileAsset.upsert as jest.Mock).mockResolvedValue({ id: 'fa96' });

    await svc.generateHandover(projectId, 'u1');

    const body = JSON.parse(((svc as any).storage.upload.mock.calls[0][1] as Buffer).toString('utf8'));
    // 结构版本升 2（2026-09-18 完整性扩展）
    expect(body.packageVersion).toBe(2);
    // 身份核验域整组入包（专家「一切」归档原则）
    expect(body.expertSignStatuses[0]).toMatchObject({
      expertName: '刘苡池', signedIn: true, signInIp: '10.1.1.5',
      confidentialityAgreed: true, disciplineAgreed: true,
      aiConsentConfirmed: true, avoidanceConfirmed: true, conflictedSupplierIds: ['s9'],
    });
    // 专家备忘：文本 + 笔迹图 FileAsset 引用（不内嵌字节）
    expect(body.expertMemos[0]).toMatchObject({
      expertName: '刘苡池', supplierName: '乙公司', contentText: '工期承诺存疑',
      scoreItemName: '商务评分', scorePointName: '商务要点1',
      ink: { fileAssetId: 'fa-ink', sha256: 'ink-sha' },
    });
    // 条款裁定（requirement-compare 产物）
    expect(body.requirementReviews[0]).toMatchObject({
      expertName: '刘苡池', supplierName: '乙公司', requirementId: 'req-7', verdict: 'dispute', note: '响应与原文不符',
    });
    // AI 分析：provenance + 每家核心结论 + 报告（docx 走 FileAsset 引用）
    expect(body.aiAnalysis).toMatchObject({ status: 'COMPLETED' });
    expect(body.aiAnalysis.aiProvenance).toEqual({ model: 'deepseek-v4-flash' });
    expect(body.aiAnalysis.bidders[0]).toMatchObject({ supplierName: '乙公司', qualificationStatus: '通过', totalScore: 91.5 });
    expect(body.aiAnalysis.report).toMatchObject({ conclusion: '无重大风险', docx: { fileAssetId: 'fa-docx', sha256: 'docx-sha' }, pdf: null });
    // 评标段监督日志（与开标文件包 supervisionLogs 同口径）
    expect(body.supervisionLogs[0]).toMatchObject({ action: '签署协议', target: '刘苡池' });
    // 补齐字段：异议裁决留痕 / 动议类型与投票理由（含专家姓名，包自描述）
    expect(body.disputes[0]).toMatchObject({ resolvedBy: 'u2', resolvedAt: '2026-09-17T12:00:00.000Z' });
    expect(body.motions[0]).toMatchObject({ type: 'dispute_resolution', createdBy: 'u2' });
    expect(body.motions[0].votes[0]).toMatchObject({ expertName: '刘苡池', vote: 'approve', reason: '同意' });
    // 澄清 A-143 证据链（签名摘要 + 附件引用 + aiSummary）
    expect(body.clarifications[0]).toMatchObject({ replyChannel: 'online', replyByName: '乙公司', aiSummary: '要点：90 天' });
    expect(body.clarifications[0].replySignature).toMatchObject({ algorithm: 'SM2/SM3', certSn: 'SN-9' });
    expect(body.clarifications[0].replyAttachmentIds).toEqual([{ fileAssetId: 'fa-att', name: '复函.pdf', sha256: 'att-sha' }]);
  });
});

describe('BidSignPacketService.getStatus（A-152 电子签名摘要列）', () => {
  beforeEach(() => jest.clearAllMocks());

  it('专家行携带 esignature 剥壳摘要（payload/签名值不出端点）+ esignatureAt；无签为 null', async () => {
    baseArrange(); // getStatus 直查：全字段 packet + findMany 回数组
    (prisma.bidExpert.findMany as jest.Mock).mockResolvedValue([
      { id: 'e1', expertName: '王建国', major: '水利水电', expertRole: '正选', isLead: true, reviewGroup: '技术组', dutyRole: '主审',
        isPurchaserRepresentative: false, signStatus: 'SIGNED', signStatusAt: new Date('2026-09-02T08:05:00Z'), signScanFileId: null,
        dissentingOpinion: null, dissentingReason: null,
        esignature: { v: 1, payload: 'p'.repeat(64), signature: 's'.repeat(128), algorithm: 'SM2/SM3', certSn: 'SN-001', verifiedAt: '2026-09-02T08:05:00Z' },
        esignatureAt: new Date('2026-09-02T08:05:00Z') },
      { id: 'e2', expertName: '李四', major: '工程造价', expertRole: '正选', isLead: false, reviewGroup: null, dutyRole: null,
        isPurchaserRepresentative: true, signStatus: 'PENDING', signStatusAt: null, signScanFileId: null,
        dissentingOpinion: null, dissentingReason: null, esignature: null, esignatureAt: null },
    ]);
    const svc = makeService();

    const status = await svc.getStatus(projectId);

    // select 必须带出两列（缺列则映射 undefined，前端拿不到摘要）
    const expertsSelect = (prisma.bidExpert.findMany as jest.Mock).mock.calls[0]?.[0]?.select;
    expect(expertsSelect?.esignature).toBe(true);
    expect(expertsSelect?.esignatureAt).toBe(true);
    expect(status.experts[0]).toMatchObject({
      expertId: 'e1',
      esignature: { algorithm: 'SM2/SM3', certSn: 'SN-001', verifiedAt: '2026-09-02T08:05:00Z' },
      esignatureAt: '2026-09-02T08:05:00.000Z',
    });
    expect((status.experts[0].esignature as any).payload).toBeUndefined(); // 剥壳：完整证据（payload/签名值）不出 getStatus
    expect((status.experts[0].esignature as any).signature).toBeUndefined();
    expect(status.experts[1]).toMatchObject({ expertId: 'e2', esignature: null, esignatureAt: null });
  });
});

describe('assertSignGateClosed（归档闸门）', () => {
  it('scope=full 三缺一 → 对应 409 明细', () => {
    expect(() => assertSignGateClosed('full', null, [])).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'SIGN_PACKET_NOT_GENERATED' }) }));
    expect(() => assertSignGateClosed('full', { closedAt: null, handoverFileAssetId: null }, ['张三'])).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'SIGN_NOT_CLOSED', error: expect.stringContaining('张三') }) }));
    expect(() => assertSignGateClosed('full', { closedAt: new Date(), handoverFileAssetId: null }, [])).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'HANDOVER_NOT_GENERATED' }) }));
  });
  it('scope=opening 流标归档豁免', () => {
    expect(() => assertSignGateClosed('opening', null, [])).not.toThrow();
  });
  it('闭环+回流齐全 → 放行', () => {
    expect(() => assertSignGateClosed('full', { closedAt: new Date(), handoverFileAssetId: 'fa' }, [])).not.toThrow();
  });
});

describe('BidSignPacketService.unregister', () => {
  beforeEach(() => jest.clearAllMocks());

  it('未登记 → 400 SIGN_NOT_REGISTERED', async () => {
    baseArrange(); // SIGN_NOT_REGISTERED 在事务内抛出 → 铺好 $queryRaw + findUnique
    (prisma.bidExpert.updateMany as jest.Mock).mockResolvedValue({ count: 0 });
    const svc = makeService();
    await expect(svc.unregister(projectId, expertId, 'u1'))
      .rejects.toMatchObject({ response: { code: 'SIGN_NOT_REGISTERED' } });
  });

  it('闭环后撤销 → 409 SIGN_PACKET_CLOSED', async () => {
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue({ projectId, closedAt: new Date() });
    const svc = makeService();
    await expect(svc.unregister(projectId, expertId, 'u1'))
      .rejects.toMatchObject({ response: { code: 'SIGN_PACKET_CLOSED' } });
  });

  it('闭环前撤销 → 原子回退 PENDING 并清空意见字段', async () => {
    baseArrange(); // 尾部 getStatus 需 findMany 回数组 + 全字段 packet
    (prisma.bidExpert.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    const svc = makeService();
    await svc.unregister(projectId, expertId, 'u1');
    expect(prisma.bidExpert.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: expertId, projectId, signStatus: { not: 'PENDING' } },
        data: { signStatus: 'PENDING', signStatusAt: null, signRegisteredBy: null, dissentingOpinion: null, dissentingReason: null },
      }),
    );
  });

  it('终审 Critical#1：已电子签名 → 400 ESIGN_NOT_REVOCABLE 且零写入（电子签名证据不可静默销毁）', async () => {
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue({ projectId, closedAt: null });
    // mockResolvedValueOnce：仅本用例一次生效，避免污染后续用例的 findFirst 缺省行为
    (prisma.bidExpert.findFirst as jest.Mock).mockResolvedValueOnce({
      id: expertId, signStatus: 'SIGNED',
      esignature: { v: 1, payload: 'p'.repeat(64), signature: 's'.repeat(128), algorithm: 'SM2/SM3', certSn: 'SN-001', verifiedAt: '2026-09-02T08:05:00Z' },
    });
    const svc = makeService();
    await expect(svc.unregister(projectId, expertId, 'u1'))
      .rejects.toMatchObject({ response: { code: 'ESIGN_NOT_REVOCABLE' } });
    expect(prisma.bidExpert.updateMany).not.toHaveBeenCalled(); // 未回退 PENDING
    expect(prisma.$transaction).not.toHaveBeenCalled(); // 事务整体未进
  });
});

describe('BidSignPacketService.buildSnapshot（A-132 分工入委员会名单 / A-151 报告附注）', () => {
  const projectId = 'p1';

  beforeEach(() => jest.clearAllMocks());

  it('committee 行携带 reviewGroup/dutyRole（未设置透传 null）', async () => {
    // buildSnapshot 首个 Promise.all：bidProject.findUnique 需项目 select 全字段；其余 findMany 系 fake 默认回 []
    (prisma.bidProject.findUnique as jest.Mock).mockResolvedValue({
      name: '测试项目', projectCode: 'BID-1', procurementMethod: '公开招标',
      openTime: null, deadline: null, scope: null, qualification: null, budget: null, leaderCoSignedAt: null,
    });
    (prisma.bidExpert.findMany as jest.Mock).mockResolvedValue([
      { id: 'e1', expertName: '张三', major: '水利水电', expertRole: '正选', isLead: true, reviewGroup: '技术组', dutyRole: '主审',
        isPurchaserRepresentative: false, signInIp: null, signInMeta: null, confidentialityAgreedAt: null, disciplineAgreedAt: null, reportConfirmedAt: null },
      { id: 'e2', expertName: '李四', major: '工程造价', expertRole: '正选', isLead: false, reviewGroup: null, dutyRole: null,
        isPurchaserRepresentative: true, signInIp: null, signInMeta: null, confidentialityAgreedAt: null, disciplineAgreedAt: null, reportConfirmedAt: null },
    ]);
    const svc = makeService();
    const snapshot = await svc.buildSnapshot(projectId);
    // select 必须带出两列（缺列则映射 undefined，报告名单显示 '—' 失真）
    const committeeSelect = (prisma.bidExpert.findMany as jest.Mock).mock.calls[0]?.[0]?.select;
    expect(committeeSelect?.reviewGroup).toBe(true);
    expect(committeeSelect?.dutyRole).toBe(true);
    expect(snapshot.committee).toHaveLength(2);
    expect(snapshot.committee[0]).toMatchObject({ name: '张三', reviewGroup: '技术组', dutyRole: '主审' });
    expect(snapshot.committee[1]).toMatchObject({ name: '李四', reviewGroup: null, dutyRole: null });
  });

  it('A-151：快照携带 reportNotes（select 带列 + 原样透传，未设置不产生字段）', async () => {
    (prisma.bidProject.findUnique as jest.Mock).mockResolvedValue({
      name: '测试项目', projectCode: 'BID-1', procurementMethod: '公开招标',
      openTime: null, deadline: null, scope: null, qualification: null, budget: null, leaderCoSignedAt: null,
      reportNotes: [{ section: '十', content: '评标过程合规。' }],
    });
    const svc = makeService();
    const snapshot = await svc.buildSnapshot(projectId);
    const projectSelect = (prisma.bidProject.findUnique as jest.Mock).mock.calls[0]?.[0]?.select;
    expect(projectSelect?.reportNotes).toBe(true);
    expect(snapshot.reportNotes).toEqual([{ section: '十', content: '评标过程合规。' }]);
  });
});

/* ── 2026-10-19 none 直接采购：个人评分确认表 →「直接采购·不评分」页（spec §4.6）── */
describe('BidSignPacketService.buildSnapshot（none 直接采购 noneEvaluation）', () => {
  const projectId = 'p1';

  beforeEach(() => {
    jest.clearAllMocks();
    // 上文（完整性扩展 v2 用例）对 bidScoreItem.findMany 的非空覆盖会跨 clearAllMocks 存留
    // （clear 只清调用记录不清实现）——两因子判定读 scoreItems.length，须显式恢复空基准
    (prisma.bidScoreItem.findMany as jest.Mock).mockResolvedValue([]);
  });

  function arrangeProject(project: Record<string, unknown>) {
    (prisma.bidProject.findUnique as jest.Mock).mockResolvedValue(project);
    (prisma.bidExpert.findMany as jest.Mock).mockResolvedValue([
      { id: 'e1', expertName: '张三', major: '水利水电', expertRole: '正选', isLead: true,
        signInIp: null, signInMeta: null, confidentialityAgreedAt: null, disciplineAgreedAt: null, reportConfirmedAt: null },
    ]);
  }

  it('none 项目：expertSheets 携带 noneEvaluation=true（select 须带 evaluationMethod 列）', async () => {
    arrangeProject({
      name: '直接采购项目', projectCode: 'ZJ-1', procurementMethod: '直接采购', evaluationMethod: 'none',
      openTime: null, deadline: null, scope: null, qualification: null, budget: null, leaderCoSignedAt: null,
    });
    const svc = makeService();
    const snapshot = await svc.buildSnapshot(projectId);

    // 缺列则映射 undefined，docx 端 if(sheet.noneEvaluation) 恒假 → none 页退化为空评分表
    const projectSelect = (prisma.bidProject.findUnique as jest.Mock).mock.calls[0]?.[0]?.select;
    expect(projectSelect?.evaluationMethod).toBe(true);
    expect(snapshot.expertSheets).toHaveLength(1);
    expect(snapshot.expertSheets[0].noneEvaluation).toBe(true);
    expect(snapshot.noneEvaluation).toBe(true); // 快照顶层同口径（主报告六/八节消费，fix轮1）
  });

  it('evaluationMethod 缺省回退采购方式派生：直接采购 → true（谓词双参防御，spec §6 F2）', async () => {
    arrangeProject({
      name: '直接采购项目', projectCode: 'ZJ-2', procurementMethod: '直接采购', evaluationMethod: null,
      openTime: null, deadline: null, scope: null, qualification: null, budget: null, leaderCoSignedAt: null,
    });
    const svc = makeService();
    const snapshot = await svc.buildSnapshot(projectId);
    expect(snapshot.expertSheets[0].noneEvaluation).toBe(true);
  });

  it('F-1 两因子：none 但已编 2 个评分项 → false（顶层与 expertSheets 均出常规评分确认表）', async () => {
    arrangeProject({
      name: '直接采购项目', projectCode: 'ZJ-3', procurementMethod: '直接采购', evaluationMethod: 'none',
      openTime: null, deadline: null, scope: null, qualification: null, budget: null, leaderCoSignedAt: null,
    });
    (prisma.bidScoreItem.findMany as jest.Mock).mockResolvedValue([
      { id: 'si1', name: '技术方案', category: 'TECHNICAL', maxScore: 60, points: [] },
      { id: 'si2', name: '商务响应', category: 'BUSINESS', maxScore: 40, points: [] },
    ]);
    const svc = makeService();
    const snapshot = await svc.buildSnapshot(projectId);
    expect(snapshot.expertSheets[0].noneEvaluation).toBe(false);
    expect(snapshot.noneEvaluation).toBe(false); // 顶层同口径（主报告六/八节仍按评分口径渲染）
  });

  it('非 none 项目：noneEvaluation=false（回归）', async () => {
    arrangeProject({
      name: '询比项目', projectCode: 'XB-1', procurementMethod: '询比采购', evaluationMethod: 'manual',
      openTime: null, deadline: null, scope: null, qualification: null, budget: null, leaderCoSignedAt: null,
    });
    const svc = makeService();
    const snapshot = await svc.buildSnapshot(projectId);
    expect(snapshot.expertSheets[0].noneEvaluation).toBe(false);
    expect(snapshot.noneEvaluation).toBe(false); // 顶层同口径（fix轮1）
  });
});

// ═══ 数据修正流程：admin 重开已闭环签字包（2026-09-24 验收落地） ═══
describe('BidSignPacketService.reopen（数据修正）', () => {
  const projectId = 'p1';

  beforeEach(() => jest.clearAllMocks());

  function arrangeClosed() {
    (prisma.bidProject.findUnique as jest.Mock).mockResolvedValue({ id: projectId, stage: 'EVALUATING', name: '测试项目' });
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue({
      id: 'pk1', projectId, sha256: 'sha-a', generatedAt: new Date(), fileAssetId: 'fa1',
      signPageScanFileId: null, closedAt: new Date('2026-09-22T04:01:27Z'), closedById: 'u9',
      handoverFileAssetId: 'hfa1', handoverSha256: 'hsha1',
    });
    (prisma.bidExpert.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.bidEvaluationResult.count as jest.Mock).mockResolvedValue(3);
  }

  it('理由为空 → 400 REOPEN_REASON_REQUIRED', async () => {
    arrangeClosed();
    const svc = makeService();
    await expect(svc.reopen(projectId, { reason: '   ' }, 'u1')).rejects.toMatchObject({
      response: { code: 'REOPEN_REASON_REQUIRED' },
    });
  });

  it('签字包未生成 → 409 SIGN_PACKET_NOT_GENERATED', async () => {
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue(null);
    const svc = makeService();
    await expect(svc.reopen(projectId, { reason: '修正' }, 'u1')).rejects.toMatchObject({
      response: { code: 'SIGN_PACKET_NOT_GENERATED' },
    });
  });

  it('未闭环 → 409 SIGN_NOT_CLOSED（未闭环走撤销登记即可，不开放整包重开）', async () => {
    arrangeClosed();
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue({
      id: 'pk1', projectId, closedAt: null, handoverFileAssetId: null,
    });
    const svc = makeService();
    await expect(svc.reopen(projectId, { reason: '修正' }, 'u1')).rejects.toMatchObject({
      response: { code: 'SIGN_NOT_CLOSED' },
    });
  });

  it('ARCHIVED 阶段 → 409（终态证据不可重开）', async () => {
    arrangeClosed();
    (prisma.bidProject.findUnique as jest.Mock).mockResolvedValue({ id: projectId, stage: 'ARCHIVED', name: '测试项目' });
    const svc = makeService();
    await expect(svc.reopen(projectId, { reason: '修正' }, 'u1')).rejects.toMatchObject({
      response: { code: 'SIGN_PACKET_STAGE_REQUIRED' },
    });
  });

  it('闭环态重开成功：解闭环+解回流引用+全员回 PENDING（含电子签名清空）+监督日志(高/admin)', async () => {
    arrangeClosed();
    const svc = makeService();
    await svc.reopen(projectId, { reason: '回填修正：签字包基于缺员数据生成' }, 'uAdmin');

    const packetUpdate = (prisma.bidSignPacket.update as jest.Mock).mock.calls[0]?.[0];
    expect(packetUpdate.where).toEqual({ projectId });
    expect(packetUpdate.data).toMatchObject({ closedAt: null, closedById: null, handoverFileAssetId: null, handoverSha256: null });

    const expertUpdate = (prisma.bidExpert.updateMany as jest.Mock).mock.calls[0]?.[0];
    expect(expertUpdate.where).toEqual({ projectId, expertRole: '正选' });
    expect(expertUpdate.data).toMatchObject({
      signStatus: 'PENDING', signStatusAt: null, signRegisteredBy: null, signScanFileId: null,
      dissentingOpinion: null, dissentingReason: null, esignature: Prisma.DbNull, esignatureAt: null,
    });

    const log = (prisma.bidSupervisionLog.create as jest.Mock).mock.calls[0]?.[0]?.data;
    expect(log.action).toBe('签字包重开（数据修正）');
    expect(log.riskFlag).toBe('高');
    expect(log.operatorRole).toBe('admin');
    expect(log.result).toContain('回填修正：签字包基于缺员数据生成');
  });
});

// ── #115（2026-11-12 B+ 裁定）：评标证据包 zip ──────────────────────────────
describe('BidSignPacketService.buildEvidenceZip — 分目录聚合 + 解包断言', () => {
  beforeEach(() => { jest.clearAllMocks(); });

  function arrangeClosedProject() {
    (prisma.bidProject.findUnique as jest.Mock).mockImplementation((a: any) => {
      if (a?.where?.id === projectId) return Promise.resolve({ id: projectId, stage: 'ARCHIVED', name: '测试项目', projectCode: 'SW-TP-1' });
      return Promise.resolve(null);
    });
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue({
      id: 'pk1', projectId, fileAssetId: 'fa-pdf', signPageScanFileId: 'fa-scan',
      handoverFileAssetId: 'fa-json', closedAt: new Date(), handoverSha256: 'sha-h',
    });
    (prisma.bidExpert.findMany as jest.Mock).mockResolvedValue([
      { expertName: '李冷欧', signScanFileId: 'fa-exp1' },
    ]);
    (prisma.bidOpeningSession.findFirst as jest.Mock).mockResolvedValue({ handoverAssetId: 'fa-open' });
    (prisma.bidSupervisionLog.findMany as jest.Mock).mockResolvedValue([
      { time: new Date('2026-10-23T07:00:00Z'), role: '系统', target: '甲公司', action: '流标', result: '测试', riskFlag: '高' },
    ]);
    (prisma.bidEvaluationResult.findMany as jest.Mock).mockResolvedValue([
      { rank: 1, supplierName: '甲公司', totalScore: '300.00', averageScore: '100.00', bidPrice: '10000', disqualified: false, recommended: true, generatedAt: new Date('2026-10-23T08:00:00Z') },
    ]);
    (prisma.aiBidAnalysisTask.findMany as jest.Mock).mockResolvedValue([{ id: 't1' }]);
    (prisma.aiBidReport.findMany as jest.Mock).mockResolvedValue([
      { id: 'r1', taskId: 't1', pdfFileId: null, docxFileId: 'fa-ai', conclusion: '正常' },
      { id: 'r2', taskId: 't1', pdfFileId: null, docxFileId: null, conclusion: '无文件' },
    ]);
    const asset = (id: string, originalName: string) => ({ id, originalName, key: `k-${id}`, sealedPath: null, sealedKey: null, clientEncrypted: false, mimeType: 'application/octet-stream' });
    (prisma.fileAsset.findUnique as jest.Mock).mockImplementation((a: any) => {
      const map: Record<string, { originalName: string }> = {
        'fa-json': asset('fa-json', '评标回流包-p1.json'),
        'fa-pdf': asset('fa-pdf', '评标签字包.pdf'),
        'fa-scan': asset('fa-scan', '主报告签字页扫描.png'),
        'fa-exp1': asset('fa-exp1', '李冷欧-签字.jpg'),
        'fa-open': asset('fa-open', '开标文件包.json'),
        'fa-ai': asset('fa-ai', 'AI报告-甲.docx'),
      };
      return Promise.resolve(map[a?.where?.id] ?? null);
    });
  }

  it('回流未生成 → 404 HANDOVER_NOT_GENERATED', async () => {
    (prisma.bidProject.findUnique as jest.Mock).mockResolvedValue({ id: projectId, stage: 'EVALUATING' });
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue({ handoverFileAssetId: null });
    const service = makeService();
    await expect(service.buildEvidenceZip(projectId)).rejects.toMatchObject({ response: { code: 'HANDOVER_NOT_GENERATED' } });
  });

  it('分目录聚合全部七类内容，文件名带项目编号', async () => {
    arrangeClosedProject();
    const service = makeService();
    const { buffer, fileName } = await service.buildEvidenceZip(projectId);

    expect(fileName).toBe('评标证据包-SW-TP-1.zip');
    const zip = await JSZip.loadAsync(buffer);
    const names = Object.keys(zip.files).filter(n => !zip.files[n].dir).sort();
    expect(names).toEqual([
      '00-回流清单/评标回流包-p1.json',
      '01-评标签字/主报告签字页扫描.png',
      '01-评标签字/李冷欧-签字.jpg',
      '01-评标签字/评标签字包.pdf',
      '02-开标移交/开标文件包.json',
      '03-监督时间线/监督日志.csv',
      '04-评标结果/评标结果.csv',
      '05-AI辅助评标/AI报告-2.json',   // 无文件 → 整行 JSON dump（'2' 码位先于 '甲'）
      '05-AI辅助评标/AI报告-甲.docx', // 有 docx 资产 → 保留资产原名取文件
    ]);
    // CSV 内容断言：监督日志行 + 评标结果（报价元侧直显、法定表头、北京时间）+ UTF-8 BOM（中文 Excel 直开不乱码）
    const logCsv = await zip.file('03-监督时间线/监督日志.csv')!.async('string');
    expect(logCsv.charCodeAt(0)).toBe(0xfeff);
    expect(logCsv).toContain('"流标"');
    expect(logCsv).toContain('"2026-10-23 15:00:00"');
    expect(logCsv).not.toContain('T07:00:00');
    const resultCsv = await zip.file('04-评标结果/评标结果.csv')!.async('string');
    expect(resultCsv.charCodeAt(0)).toBe(0xfeff);
    expect(resultCsv).toContain('"排名","投标人","总分","平均分","投标报价（元）","否决投标","中标候选人","生成时间"');
    expect(resultCsv).not.toContain('"废标"');
    expect(resultCsv).toContain('"甲公司"');
    expect(resultCsv).toContain('"10000"');
    expect(resultCsv).toContain('"2026-10-23 16:00:00"');
    expect(resultCsv).not.toContain('T08:00:00');
  });

  it('CSV 公式注入中和：监督日志 result 含供应商自由文本 =HYPERLINK → 前置单引号', async () => {
    arrangeClosedProject();
    (prisma.bidSupervisionLog.findMany as jest.Mock).mockResolvedValue([
      { time: new Date('2026-10-23T07:00:00Z'), role: '供应商', target: '甲公司', action: '开标异议', result: '=HYPERLINK("http://evil.example","点我")', riskFlag: '中' },
    ]);
    const service = makeService();
    const { buffer } = await service.buildEvidenceZip(projectId);
    const zip = await JSZip.loadAsync(buffer);
    const csv = await zip.file('03-监督时间线/监督日志.csv')!.async('string');
    expect(csv).toContain('\'=HYPERLINK(""http://evil.example""'); // = 开头值被前置 ' 中和（引号翻倍 RFC 4180）
  });

  it('同名扫描件按目录去重加 (2) 后缀，不静默覆盖（jszip 同名写入只留最后一条）', async () => {
    arrangeClosedProject();
    (prisma.bidExpert.findMany as jest.Mock).mockResolvedValue([
      { expertName: '专家甲', signScanFileId: 'fa-exp1' },
      { expertName: '专家乙', signScanFileId: 'fa-exp2' },
    ]);
    const orig = (prisma.fileAsset.findUnique as jest.Mock).getMockImplementation();
    (prisma.fileAsset.findUnique as jest.Mock).mockImplementation(async (a: any) => {
      if (a?.where?.id === 'fa-exp2') {
        return { id: 'fa-exp2', originalName: '李冷欧-签字.jpg', key: 'k-fa-exp2', sealedPath: null, sealedKey: null, clientEncrypted: false, mimeType: 'image/jpeg' };
      }
      return orig!(a);
    });
    const service = makeService();
    const { buffer } = await service.buildEvidenceZip(projectId);
    const zip = await JSZip.loadAsync(buffer);
    const names = Object.keys(zip.files).filter(n => n.startsWith('01-'));
    expect(names).toContain('01-评标签字/李冷欧-签字.jpg');
    expect(names).toContain('01-评标签字/李冷欧-签字(2).jpg');
  });

  it('originalName 含路径分隔符 → 白名单化落在预定目录内（zip-slip 防御，CR-06）', async () => {
    arrangeClosedProject();
    const orig = (prisma.fileAsset.findUnique as jest.Mock).getMockImplementation();
    (prisma.fileAsset.findUnique as jest.Mock).mockImplementation(async (a: any) => {
      const r = await orig!(a);
      if (a?.where?.id === 'fa-exp1') return { ...r, originalName: '../../evil/签字.jpg' };
      return r;
    });
    const service = makeService();
    const { buffer } = await service.buildEvidenceZip(projectId);
    const zip = await JSZip.loadAsync(buffer);
    const names = Object.keys(zip.files).filter(n => !zip.files[n].dir);
    expect(names).toContain('01-评标签字/.._.._evil_签字.jpg'); // 分隔符换 _
    expect(names.every(n => /^0[0-5]-/.test(n))).toBe(true); // 无目录外条目
  });

  it('sealedPath 有值（旧轨密封缺 sealedKey）防御性跳过，不把密文打进包', async () => {
    arrangeClosedProject();
    const orig = (prisma.fileAsset.findUnique as jest.Mock).getMockImplementation();
    (prisma.fileAsset.findUnique as jest.Mock).mockImplementation(async (a: any) => {
      const r = await orig!(a);
      return r ? { ...r, sealedPath: 'sealed/legacy-obj', sealedKey: null } : r;
    });
    const service = makeService();
    const { buffer } = await service.buildEvidenceZip(projectId);
    const zip = await JSZip.loadAsync(buffer);
    expect(Object.keys(zip.files).filter(n => !zip.files[n].dir).sort()).toEqual(['03-监督时间线/监督日志.csv', '04-评标结果/评标结果.csv', '05-AI辅助评标/AI报告-2.json']);
  });

  it('密封/加密资产防御性跳过，不中断打包', async () => {
    arrangeClosedProject();
    (prisma.fileAsset.findUnique as jest.Mock).mockImplementation((a: any) =>
      Promise.resolve({ id: a?.where?.id, originalName: 'x.pdf', key: 'k', sealedPath: null, sealedKey: 'wrapped-key', clientEncrypted: false, mimeType: 'application/pdf' }));
    const service = makeService();
    const { buffer } = await service.buildEvidenceZip(projectId);
    const zip = await JSZip.loadAsync(buffer);
    // 全部文件资产被跳过 → 仅剩 CSV 两件 + AI JSON dump
    expect(Object.keys(zip.files).filter(n => !zip.files[n].dir).sort()).toEqual(['03-监督时间线/监督日志.csv', '04-评标结果/评标结果.csv', '05-AI辅助评标/AI报告-2.json']);
  });
});

/* ── 2026-11-18 遗留待办 §五.1：配对留档照三件套入签字包链路
 *（buildSnapshot select 双路透传 / generateHandover expertSignStatuses 与 :3007 核验矩阵载荷同构） ── */
describe('BidSignPacketService 配对留档照（§五.1）', () => {
  beforeEach(() => jest.clearAllMocks());

  it('buildSnapshot：select 带三列 + committee 与 identityVerified.pairingPhoto 双路透传（At→ISO）', async () => {
    (prisma.bidProject.findUnique as jest.Mock).mockResolvedValue({
      name: '测试项目', projectCode: 'BID-1', procurementMethod: '公开招标',
      openTime: null, deadline: null, scope: null, qualification: null, budget: null, leaderCoSignedAt: null,
    });
    (prisma.bidExpert.findMany as jest.Mock).mockResolvedValue([
      { id: 'e1', expertName: '张三', major: '水利水电', expertRole: '正选', isLead: true, reviewGroup: null, dutyRole: null,
        isPurchaserRepresentative: false, signInIp: '10.0.0.1', signInMeta: { timestamp: '2026-11-18T08:00:00.000Z', method: 'id_card' },
        confidentialityAgreedAt: null, disciplineAgreedAt: null, reportConfirmedAt: null, signedIn: true,
        aiConsentConfirmed: true, aiConsentAt: null, avoidanceConfirmed: true,
        transferPhotoAssetId: 'fa-pair-1', transferPhotoAt: new Date('2026-11-18T09:32:00Z'), transferPhotoOcclusion: 'passed' },
    ]);
    const svc = makeService();
    const snapshot = await svc.buildSnapshot(projectId);
    const select = (prisma.bidExpert.findMany as jest.Mock).mock.calls[0]?.[0]?.select;
    expect(select?.transferPhotoAssetId).toBe(true);
    expect(select?.transferPhotoAt).toBe(true);
    expect(select?.transferPhotoOcclusion).toBe(true);
    expect(snapshot.committee[0]).toMatchObject({ transferPhotoAssetId: 'fa-pair-1', transferPhotoAt: '2026-11-18T09:32:00.000Z', transferPhotoOcclusion: 'passed' });
    expect(snapshot.expertSheets[0].trace.identityVerified.pairingPhoto).toEqual({ assetId: 'fa-pair-1', at: '2026-11-18T09:32:00.000Z', occlusion: 'passed' });
  });

  it('generateHandover：expertSignStatuses 携带 pairingPhoto（无配对 → null）', async () => {
    baseArrange();
    (prisma.bidSignPacket.findUnique as jest.Mock).mockResolvedValue({
      id: 'pk1', projectId, sha256: 'sha-a', generatedAt: new Date(), fileAssetId: 'fa1',
      signPageScanFileId: null, closedAt: new Date(), handoverFileAssetId: null, handoverSha256: null,
    });
    (prisma.bidExpert.findMany as jest.Mock).mockResolvedValue([
      { expertName: '王建国', expertRole: '正选', signStatus: 'SIGNED', signStatusAt: new Date(), signScanFileId: null,
        dissentingOpinion: null, dissentingReason: null, esignature: null, esignatureAt: null,
        signedIn: true, signInIp: '10.0.0.1', signInMeta: { timestamp: '2026-11-18T08:00:00.000Z' },
        confidentialityAgreed: true, confidentialityAgreedAt: null, disciplineAgreed: true, disciplineAgreedAt: null,
        aiConsentConfirmed: true, aiConsentAt: null, avoidanceConfirmed: true, conflictedSupplierIds: [],
        transferPhotoAssetId: 'fa-pair-1', transferPhotoAt: new Date('2026-11-18T09:32:00Z'), transferPhotoOcclusion: 'unchecked' },
      { expertName: '李四', expertRole: '正选', signStatus: 'SIGNED', signStatusAt: new Date(), signScanFileId: null,
        dissentingOpinion: null, dissentingReason: null, esignature: null, esignatureAt: null,
        signedIn: true, signInIp: '10.0.0.2', signInMeta: { timestamp: '2026-11-18T08:10:00.000Z', photoAssetId: 'fa-sign-1' },
        confidentialityAgreed: true, confidentialityAgreedAt: null, disciplineAgreed: true, disciplineAgreedAt: null,
        aiConsentConfirmed: true, aiConsentAt: null, avoidanceConfirmed: true, conflictedSupplierIds: [],
        transferPhotoAssetId: null, transferPhotoAt: null, transferPhotoOcclusion: null },
    ]);
    const svc = makeService();
    (svc as any).storage.upload.mockResolvedValue(undefined);
    (prisma.fileAsset.upsert as jest.Mock).mockResolvedValue({ id: 'fa97' });
    (svc as any).evalResults.buildEvaluationPackage.mockResolvedValue({});

    await svc.generateHandover(projectId, 'u1');

    const body = JSON.parse(((svc as any).storage.upload.mock.calls[0][1] as Buffer).toString('utf8'));
    expect(body.expertSignStatuses[0].pairingPhoto).toEqual({ assetId: 'fa-pair-1', at: '2026-11-18T09:32:00.000Z', occlusion: 'unchecked' });
    expect(body.expertSignStatuses[1].pairingPhoto).toBeNull();
    const select = (prisma.bidExpert.findMany as jest.Mock).mock.calls[0]?.[0]?.select;
    expect(select?.transferPhotoAssetId).toBe(true);
  });
});

describe('BidSignPacketService.buildSnapshot（QP-07 符合要求的投标一览表 / 五、否决投标的情况说明）', () => {
  beforeEach(() => jest.clearAllMocks());

  const PASSFAIL_REASON = '经评标委员会表决，资格审查不通过（不通过 2/3 票），依据招标文件规定予以废标';
  const OVER_CEILING_REASON = '最终报价超过最高限价，依据招标文件规定予以废标';

  function arrangeRejectedAndQualified() {
    (prisma.bidProject.findUnique as jest.Mock).mockResolvedValue({
      name: '测试项目', projectCode: 'BID-QP07', procurementMethod: '公开招标',
      evaluationMethod: 'comprehensive', openTime: null, deadline: null,
      scope: null, qualification: null, budget: null, leaderCoSignedAt: null, reportNotes: null,
    });
    (prisma.bidExpert.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.bidOpeningRecord.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.bidSupplier.findMany as jest.Mock).mockResolvedValue([
      { id: 's-ok', supplierName: '合格甲公司', createdAt: new Date('2026-08-11T08:00:00Z'), submitStatus: '已提交', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', bidValidity: 'valid' },
      { id: 's-revoked', supplierName: '复议恢复乙公司', createdAt: new Date('2026-08-11T08:05:00Z'), submitStatus: '已提交', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', bidValidity: 'valid' },
      // 通过性审查否决：两条 BidInvalidBid（逐评分项）+ 结果行否决
      { id: 's-passfail', supplierName: '否决丙公司', createdAt: new Date('2026-08-11T08:10:00Z'), submitStatus: '已提交', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', bidValidity: 'invalid' },
      // 超限价否决：只有结果行的 disqualified/disqualifiedReason，不落 BidInvalidBid
      { id: 's-overceiling', supplierName: '超限价丁公司', createdAt: new Date('2026-08-11T08:15:00Z'), submitStatus: '已提交', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', bidValidity: 'valid' },
      // 只有否决记录、没有结果行（生成结果时已被 bidValidity 排除出排名）
      { id: 's-manual', supplierName: '仅否决记录己公司', createdAt: new Date('2026-08-11T08:16:00Z'), submitStatus: '已提交', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', bidValidity: 'invalid' },
      { id: 's-withdrawn', supplierName: '撤回戊公司', createdAt: new Date('2026-08-11T08:20:00Z'), submitStatus: '已撤回', decryptStatus: 'PENDING', confirmStatus: 'PENDING', bidValidity: null },
      { id: 's-unsubmitted', supplierName: '仅下载庚公司', createdAt: new Date('2026-08-11T08:25:00Z'), submitStatus: '待提交', decryptStatus: 'PENDING', confirmStatus: 'PENDING', bidValidity: null },
      { id: 's-danger', supplierName: '解密异常辛公司', createdAt: new Date('2026-08-11T08:30:00Z'), submitStatus: '已提交', decryptStatus: 'DANGER', confirmStatus: 'EXCEPTION', bidValidity: null },
      // 枚举列在库里有默认值，生产不会缺字段；缺字段的行不得按「未填写」放行
      { id: 's-bare', supplierName: '缺字段壬公司', createdAt: new Date('2026-08-11T08:35:00Z'), bidValidity: null },
    ]);
    (prisma.bidInvalidBid.findMany as jest.Mock).mockResolvedValue([
      { id: 'ib-1', supplierId: 's-passfail', status: 'invalid', reason: '通过性审查不通过票过半（2/3）', createdAt: new Date('2026-08-11T09:00:00Z') },
      { id: 'ib-2', supplierId: 's-passfail', status: 'invalid', reason: '通过性审查不通过票过半（2/3）', createdAt: new Date('2026-08-11T09:01:00Z') },
      { id: 'ib-3', supplierId: 's-revoked', status: 'revoked', reason: '复议已撤销', createdAt: new Date('2026-08-11T09:02:00Z') },
      { id: 'ib-4', supplierId: 's-manual', status: 'invalid', reason: '主持人标记：资质证书过期', createdAt: new Date('2026-08-11T09:03:00Z') },
    ]);
    (prisma.bidScoreItem.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.bidEvaluationResult.findMany as jest.Mock).mockResolvedValue([
      { supplierId: 's-ok', supplierName: '合格甲公司', totalScore: '90', averageScore: '90', rank: 1, recommended: true, disqualified: false, disqualifiedReason: null, bidPrice: '100000' },
      { supplierId: 's-revoked', supplierName: '复议恢复乙公司', totalScore: '85', averageScore: '85', rank: 2, recommended: false, disqualified: false, disqualifiedReason: null, bidPrice: '110000' },
      { supplierId: 's-passfail', supplierName: '否决丙公司', totalScore: '0', averageScore: '0', rank: 3, recommended: false, disqualified: true, disqualifiedReason: PASSFAIL_REASON, bidPrice: '120000' },
      { supplierId: 's-overceiling', supplierName: '超限价丁公司', totalScore: '0', averageScore: '0', rank: 4, recommended: false, disqualified: true, disqualifiedReason: OVER_CEILING_REASON, bidPrice: '999999' },
    ]);
    (prisma.expertDispute.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.bidClarification.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.bidMotion.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.bidSupervisionLog.findMany as jest.Mock).mockResolvedValue([]);
  }

  it('四、符合要求的投标一览表只列未被否决的有效投标人：排除撤回/未投/解密异常/否决投标/缺字段行，保留已撤销否决的投标人', async () => {
    arrangeRejectedAndQualified();
    const svc = makeService();
    const snapshot = await svc.buildSnapshot(projectId);

    expect(snapshot.bids.map(b => b.supplierName)).toEqual(['合格甲公司', '复议恢复乙公司']);
    for (const excluded of ['否决丙公司', '超限价丁公司', '仅否决记录己公司', '撤回戊公司', '仅下载庚公司', '解密异常辛公司', '缺字段壬公司']) {
      expect(snapshot.bids.map(b => b.supplierName)).not.toContain(excluded);
    }
  });

  it('五、否决投标的情况说明：超限价否决家（只有结果行）必须出现并带原因；每家一行、原因取结果行落列文案', async () => {
    arrangeRejectedAndQualified();
    const svc = makeService();
    const snapshot = await svc.buildSnapshot(projectId);

    expect(snapshot.invalidBids).toEqual([
      // 结果行为准、按名次序；多项不通过已合并成一句，不按 BidInvalidBid 逐评分项重复出行
      { supplierName: '否决丙公司', reason: PASSFAIL_REASON },
      { supplierName: '超限价丁公司', reason: OVER_CEILING_REASON },
      // 没有结果行的否决记录补在后面
      { supplierName: '仅否决记录己公司', reason: '主持人标记：资质证书过期' },
    ]);
    // 已撤销的否决记录不出现在第五节
    expect(snapshot.invalidBids.map(b => b.supplierName)).not.toContain('复议恢复乙公司');
    // 原因随结果行入包，供渲染层兜底
    expect(snapshot.results.find(r => r.supplierName === '超限价丁公司')).toMatchObject({ disqualified: true, disqualifiedReason: OVER_CEILING_REASON });
    // 否决记录按创建时间排序读取=出字确定
    expect(prisma.bidInvalidBid.findMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: { createdAt: 'asc' } }));
  });

  it('终审修复①：兜底路径按供应商归并——一家两条否决记录（没有结果行）第五节只有一行、原因两句都在，同文记录去重，家序按记录创建时间', async () => {
    arrangeRejectedAndQualified();
    (prisma.bidInvalidBid.findMany as jest.Mock).mockResolvedValue([
      { id: 'ib-4', supplierId: 's-manual', status: 'invalid', reason: '主持人标记：资质证书过期', createdAt: new Date('2026-08-11T09:03:00Z') },
      // 逐评分项的通过性否决：另一条记录、另一种原因
      { id: 'ib-5', supplierId: 's-manual', status: 'invalid', reason: '通过性审查不通过票过半（2/3）', createdAt: new Date('2026-08-11T09:04:00Z') },
      // 同一家的第三条记录但原因与前一条相同（两个通过性项票数一样）——同文不重复出
      { id: 'ib-6', supplierId: 's-manual', status: 'invalid', reason: '通过性审查不通过票过半（2/3）', createdAt: new Date('2026-08-11T09:05:00Z') },
      // 超限价丁公司有结果行（原因已落列）：它的否决记录不叠加到结果行原因上，仍只有结果行那一句
      { id: 'ib-7', supplierId: 's-overceiling', status: 'invalid', reason: '异议裁决废标：报价不符', createdAt: new Date('2026-08-11T09:06:00Z') },
    ]);
    const svc = makeService();
    const snapshot = await svc.buildSnapshot(projectId);

    const manualRows = snapshot.invalidBids.filter(b => b.supplierName === '仅否决记录己公司');
    expect(manualRows).toHaveLength(1);
    expect(manualRows[0]).toEqual({ supplierName: '仅否决记录己公司', reason: '主持人标记：资质证书过期；通过性审查不通过票过半（2/3）' });
    // 家序：结果行（名次序）在前，兜底记录按创建时间在后
    expect(snapshot.invalidBids.map(b => b.supplierName)).toEqual(['否决丙公司', '超限价丁公司', '仅否决记录己公司']);
    expect(snapshot.invalidBids.find(b => b.supplierName === '超限价丁公司')?.reason).toBe(OVER_CEILING_REASON);
  });

  it('终审修复②：存量无原因的结果行（disqualifiedReason=null）回退取该家未撤销否决记录的原因；没有未撤销记录的仍为 null', async () => {
    arrangeRejectedAndQualified();
    // 否决丙公司：结果行否决但原因列为空（#151 加列前生成的存量行）——原因从它的两条否决记录归并而来
    (prisma.bidEvaluationResult.findMany as jest.Mock).mockResolvedValue([
      { supplierId: 's-ok', supplierName: '合格甲公司', totalScore: '90', averageScore: '90', rank: 1, recommended: true, disqualified: false, disqualifiedReason: null, bidPrice: '100000' },
      { supplierId: 's-passfail', supplierName: '否决丙公司', totalScore: '0', averageScore: '0', rank: 2, recommended: false, disqualified: true, disqualifiedReason: null, bidPrice: '120000' },
      { supplierId: 's-legacy', supplierName: '存量无记录癸公司', totalScore: '0', averageScore: '0', rank: 3, recommended: false, disqualified: true, disqualifiedReason: null, bidPrice: '130000' },
    ]);
    // 存量无记录癸公司只有一条已撤销的记录——撤销的不算
    (prisma.bidInvalidBid.findMany as jest.Mock).mockResolvedValue([
      { id: 'ib-1', supplierId: 's-passfail', status: 'invalid', reason: '通过性审查不通过票过半（2/3）', createdAt: new Date('2026-08-11T09:00:00Z') },
      { id: 'ib-2', supplierId: 's-passfail', status: 'invalid', reason: '通过性审查不通过票过半（2/3）', createdAt: new Date('2026-08-11T09:01:00Z') },
      { id: 'ib-7', supplierId: 's-legacy', status: 'revoked', reason: '已撤销的旧原因', createdAt: new Date('2026-08-11T09:02:00Z') },
    ]);
    const svc = makeService();
    const snapshot = await svc.buildSnapshot(projectId);

    expect(snapshot.invalidBids).toEqual([
      { supplierName: '否决丙公司', reason: '通过性审查不通过票过半（2/3）' },
      { supplierName: '存量无记录癸公司', reason: null },
    ]);
    // 该家仍不出现在第四节（结果行否决标记仍在）
    expect(snapshot.bids.map(b => b.supplierName)).not.toContain('否决丙公司');
  });

  it('复核撤销否决后（否决记录已撤销、结果行已清除、有效标记已恢复）第五节不再列该家、第四节重新列入', async () => {
    arrangeRejectedAndQualified();
    // 撤销后的库内状态：否决记录 status=revoked；revokeInvalidBid 已清除旧结果行（此时只剩合格家）；
    // bidValidity 恢复 valid
    (prisma.bidInvalidBid.findMany as jest.Mock).mockResolvedValue([
      { id: 'ib-1', supplierId: 's-passfail', status: 'revoked', reason: '通过性审查不通过票过半（2/3）', revokedAt: new Date('2026-08-12T01:00:00Z'), createdAt: new Date('2026-08-11T09:00:00Z') },
    ]);
    (prisma.bidEvaluationResult.findMany as jest.Mock).mockResolvedValue([
      { supplierId: 's-ok', supplierName: '合格甲公司', totalScore: '90', averageScore: '90', rank: 1, recommended: true, disqualified: false, disqualifiedReason: null, bidPrice: '100000' },
    ]);
    (prisma.bidSupplier.findMany as jest.Mock).mockResolvedValue([
      { id: 's-ok', supplierName: '合格甲公司', createdAt: new Date('2026-08-11T08:00:00Z'), submitStatus: '已提交', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', bidValidity: 'valid' },
      { id: 's-passfail', supplierName: '否决丙公司', createdAt: new Date('2026-08-11T08:10:00Z'), submitStatus: '已提交', decryptStatus: 'SUCCESS', confirmStatus: 'CONFIRMED', bidValidity: 'valid' },
    ]);
    const svc = makeService();
    const snapshot = await svc.buildSnapshot(projectId);

    expect(snapshot.invalidBids).toEqual([]);
    expect(snapshot.bids.map(b => b.supplierName)).toEqual(['合格甲公司', '否决丙公司']);
  });
});
