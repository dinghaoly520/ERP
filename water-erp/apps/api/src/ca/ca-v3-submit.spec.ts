/**
 * dual-v3 submitBidV3 行为级单测（评审修复轮——替换原空转 spec）
 * 覆盖：C2 名册/serverSubmittedAt 落库、I1 baseRevision CAS+P2002→409、
 *      I2 操作单次性 CAS commit、I6 assetId 归属、I7 context 交叉
 */
import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { SupplierPortalService } from '../supplier-portal/supplier-portal.service';
import { DEFAULT_OPENING_FIELDS, computeOpeningFieldConfigHash } from '../bid/opening-field-config.util';

jest.mock('../upload/minio.client', () => ({
  minioClient: { getObject: jest.fn(), putObject: jest.fn(), removeObject: jest.fn() },
  MINIO_BUCKET: 'test-bucket',
}));
import { Readable } from 'stream';
import { minioClient } from '../upload/minio.client';
beforeEach(() => {
  (minioClient.getObject as jest.Mock).mockReset().mockReturnValue(Readable.from([Buffer.from('outer-cipher')]));
});

const mockVerify = jest.fn();
const mockBidBackup = {
  stageBackup: jest.fn().mockImplementation(async (i: any) => ({ backupKey: `bk-${i.fileRole}`, ...i })),
  persistBackup: jest.fn().mockResolvedValue({}),
};

const BASE_CTX = { projectId: 'proj-1', supplierId: 'sup-1', submissionId: '', revision: 1, signingBindingId: 'b-1', signingCertFingerprint: 'f'.repeat(64) };
const mkEnvelope = (over: Record<string, any> = {}) => ({
  version: 'dual-v3', canonicalVersion: 'erp-json-v1', provider: 'scca',
  context: { ...BASE_CTX, ...(over.context ?? {}) },
  files: { technical: { assetId: 'fa-mine', plainSha256: 'p'.repeat(64), plainBytes: 1, innerSha256: 'i'.repeat(64), innerBytes: 2, outerSha256: 'o'.repeat(64), outerBytes: 3, kself: { format: 'scca-pkcs7-base64', recipientCertFingerprint: 'e'.repeat(64), value: 'P7'.repeat(60) }, kadmin: { format: 'sm2-c1c3c2-hex', adminCertId: 'ac-1', value: '04' + 'ab'.repeat(32) } } },
  sealedFields: { cipherFormat: 'sm4-cbc-pkcs7-hex', cipher: 'aa', cipherSha256: 'c'.repeat(64), cipherBytes: 1, kself: { format: 'scca-pkcs7-base64', recipientCertFingerprint: 'e'.repeat(64), value: 'P7'.repeat(60) } },
  fieldsCommit: 'a'.repeat(64),
  ...(({ context, ...rest }: any = over) => rest)(),
});

const tx = () => ({
  supplierBidSubmission: {
    findUnique: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockResolvedValue({ id: 'sub-1', revision: 0, status: 'submitted' }),
    update: jest.fn().mockResolvedValue({}),
  },
  bidSupplier: {
    findFirst: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockResolvedValue({}),
    update: jest.fn().mockResolvedValue({}),
  },
  submissionVersion: { create: jest.fn().mockResolvedValue({}) },
  outbox: { create: jest.fn().mockResolvedValue({}) },
  caOperation: { update: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  // P3-2：投递事务内行锁复查 stage/deadline
  $queryRaw: jest.fn().mockResolvedValue([]),
  bidProject: { findUnique: jest.fn().mockResolvedValue({ stage: 'SUBMIT', deadline: null }) },
});

const mkSvc = (prisma: any) => new SupplierPortalService(
  prisma, {} as any, {} as any, mockBidBackup as any, {} as any, {} as any, {} as any, {} as any, {} as any,
  undefined, undefined, { verifySignature: mockVerify } as any,
);

describe('submitBidV3（评审修复轮）', () => {
  let prisma: any;
  let t: ReturnType<typeof tx>;
  beforeEach(() => {
    mockVerify.mockReset();
    mockVerify.mockResolvedValue({ ok: true, signerSerialHex: 'aa', statusCoverage: ['chain'] });
    t = tx();
    prisma = {
      caOperation: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'op-1', subjectId: 'sup-1', purpose: 'submit', status: 'PAYLOAD_READY',
          result: { canonical: JSON.stringify(mkEnvelope()), canonicalSha256: 'c'.repeat(64) },
        }),
      },
      supplierCert: { findFirst: jest.fn().mockResolvedValue({ certSn: 'SN1', publicKey: '04ab', credentialScheme: 'scca-pkcs7', signingCaCertificate: { serialHex: 'aa', sha256Fingerprint: 'e'.repeat(64) } }) },
      // submitBid 前置链（self 检查/I6 归属查询共用）+ v3 事务
      supplier: { findUnique: jest.fn().mockResolvedValue({ id: 'sup-1', name: '测试供应商', userId: 'user-1', status: 'APPROVED', isTemporary: false }) },
      supplierBidSubmission: { findUnique: jest.fn().mockResolvedValue(null) },
      bidProject: { findUnique: jest.fn().mockResolvedValue({ id: 'proj-1', stage: 'SUBMIT', deadline: new Date(Date.now() + 86400000), procurementMethod: '公开招标', projectManagementItemId: null, bondRequired: false }) },
      announcement: { findFirst: jest.fn().mockResolvedValue({ id: 'a-1' }), findMany: jest.fn().mockResolvedValue([]) },
      // 2026-12-18 公告腿（isIntentApplicable 无文件行反查）：默认无 PMI 行
      projectManagementItem: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null) },
      bidSupplier: { findFirst: jest.fn().mockResolvedValue(null) },
      // 投递前置意向闸（2026-11-12 Task 4）：submitBid 先经 isIntentApplicable——null 文件行且无已发布公告→非公开项目→豁免（空桩先例同 T8/T9）
      bidDocument: { findFirst: jest.fn().mockResolvedValue(null) },
      fileAsset: {
        findMany: jest.fn().mockResolvedValue([{ id: 'fa-mine', uploaderId: 'user-1', category: 'bid_document' }]), // P3-4：category 闸用例化
        // 暂存行须带实算 sha256 且与信封 files[].outerSha256 严格一致（首投暂存闸 N13-A / F8：
        // 缺省或不符即 400 OUTER_HASH_MISMATCH，到不了本套件各用例真正要测的场景）
        findUnique: jest.fn().mockResolvedValue({ id: 'fa-mine', key: 'v3-staging/x.outer', sha256: 'o'.repeat(64) }),
      },
      tx: t,
      $transaction: async (fn: (x: any) => Promise<any>) => fn(t),
    };
  });

  const call = (over: Record<string, any> = {}) =>
    mkSvc(prisma).submitBid('sup-1', 'proj-1', {
      operationId: 'op-1', signatureFormat: 'scca-pkcs7-base64', signP7: 'MII.', ...over,
    } as any, '192.0.2.10');

  test('成功：名册写入+receiptNo 生成+serverSubmittedAt 落列+操作 CAS commit', async () => {
    const result = await call();
    expect(result).toEqual({ submissionId: 'sub-1', revision: 1 });
    // C2：BidSupplier 名册（投递即入册——开标名单/回执编号数据源）
    expect(t.bidSupplier.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        projectId: 'proj-1', supplierId: 'sup-1', supplierName: '测试供应商',
        submitStatus: '已提交', receiptNo: expect.stringMatching(/^TB-\d{8}-\d{3}$/),
      }),
    }));
    // C2：serverSubmittedAt（审计信任锚点）随递交落列（首投随 create；重投随 status update）
    expect(t.supplierBidSubmission.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'submitted', serverSubmittedAt: expect.any(Date) }),
    }));
    expect(t.supplierBidSubmission.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ revision: 1, envelopeVersion: 'dual-v3' }),
    }));
    expect(t.submissionVersion.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ submissionId: 'sub-1', revision: 1, envelopeHash: 'c'.repeat(64) }),
    }));
    // I2：操作 commit 走条件 CAS（PAYLOAD_READY→COMMITTED 单次）
    expect(t.caOperation.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'op-1', status: 'PAYLOAD_READY' },
      data: expect.objectContaining({ status: 'COMMITTED' }),
    }));
    // 终审 C-1 回归钉：生产 payload 必含 projectId——消费者按其寻址主持人，缺省=通知零送达
    expect(t.outbox.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        topic: 'bid.submitted.v3',
        payload: expect.objectContaining({ projectId: 'proj-1', submissionId: 'sub-1', revision: 1 }),
      }),
    }));
    // T4（阶段2.5）+ P0-2b：未解密备份固化——走服务端 sourceCopy，不再经 getObject 回读整文件到内存
    expect(minioClient.getObject).not.toHaveBeenCalled();
    expect(mockBidBackup.stageBackup).toHaveBeenCalledWith(expect.objectContaining({
      fileRole: 'technical',
      sealedPath: 'v3-staging/x.outer',
      sourceCopy: {
        sourceKey: 'v3-staging/x.outer',
        sha256: 'o'.repeat(64),
        size: 3,
      },
      wrappedDek: expect.stringContaining('kadmin'),
      plaintextSha256: 'p'.repeat(64),
    }));
    expect(mockBidBackup.persistBackup).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ fileRole: 'technical' }),
      expect.objectContaining({ cryptoVersion: 'dual-envelope-v3', submissionId: 'sub-1', revision: 1 }),
    );
  });

  test('T8 名册兜底：存量 null-supplierId 行按 supplierName 命中 → update 不建重复行', async () => {
    t.bidSupplier.findFirst.mockResolvedValue({ id: 'bs-legacy', supplierId: null, receiptNo: 'TB-EXIST-001' });
    await call();
    expect(t.bidSupplier.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'bs-legacy' },
      data: expect.objectContaining({ supplierId: 'sup-1', submitStatus: '已提交' }),
    }));
    expect(t.bidSupplier.create).not.toHaveBeenCalled();
  });

  test('#101 名册行已存在且无回执号 → update 分支补生成 TB- 号并传给备份固化', async () => {
    mockBidBackup.persistBackup.mockClear();
    let findCalls = 0;
    t.bidSupplier.findFirst.mockImplementation(async () => {
      findCalls += 1;
      // 首查返回已存在但无回执号的名册行；后续为 nextBidReceiptNo 的撞号查重（返回 null）
      return findCalls === 1
        ? { id: 'bs-existing', supplierId: 'sup-1', supplierName: '测试供应商', receiptNo: null }
        : null;
    });

    await call();

    expect(t.bidSupplier.create).not.toHaveBeenCalled();
    expect(t.bidSupplier.update).toHaveBeenCalledTimes(1);
    const upd = t.bidSupplier.update.mock.calls[0][0];
    expect(upd.where).toEqual({ id: 'bs-existing' });
    expect(upd.data.receiptNo).toMatch(/^TB-\d{8}-\d{3}$/);
    expect(upd.data.submitStatus).toBe('已提交');
    expect(mockBidBackup.persistBackup).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ receiptNo: upd.data.receiptNo }),
    );
  });

  test('#101 名册行已有回执号 → update 不覆盖（幂等；data 不含 receiptNo 键，备份沿用原号）', async () => {
    mockBidBackup.persistBackup.mockClear();
    t.bidSupplier.findFirst.mockResolvedValue({
      id: 'bs-existing', supplierId: 'sup-1', supplierName: '测试供应商', receiptNo: 'TB-20260101-001',
    });

    await call();

    expect(t.bidSupplier.create).not.toHaveBeenCalled();
    expect(t.bidSupplier.update).toHaveBeenCalledTimes(1);
    const upd = t.bidSupplier.update.mock.calls[0][0];
    expect(upd.where).toEqual({ id: 'bs-existing' });
    expect(upd.data).not.toHaveProperty('receiptNo');
    expect(upd.data.submitStatus).toBe('已提交');
    expect(mockBidBackup.persistBackup).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ receiptNo: 'TB-20260101-001' }),
    );
  });

  test('I1：baseRevision 与服务端不符 → 409 REVISION_CONFLICT（客户端 CAS）', async () => {
    t.supplierBidSubmission.findUnique.mockResolvedValue({ id: 'sub-1', revision: 2, status: 'withdrawn' });
    t.supplierBidSubmission.update.mockResolvedValue({});
    await expect(call({ baseRevision: 1 })).rejects.toThrow(ConflictException);
  });

  test('I1：SubmissionVersion 唯一索引 P2002 → 409 REVISION_CONFLICT（非裸 500）', async () => {
    t.submissionVersion.create.mockRejectedValue({ code: 'P2002' });
    await expect(call()).rejects.toThrow(ConflictException);
  });

  test('I6：信封 assetId 非本人上传 → 400 FILE_NOT_OWNED', async () => {
    prisma.fileAsset.findMany.mockResolvedValue([{ id: 'fa-mine', uploaderId: 'user-OTHER' }]);
    await expect(call()).rejects.toThrow(BadRequestException);
  });

  test('N13-A：暂存资产实算哈希与信封声明不符 → 400 OUTER_HASH_MISMATCH（首投即拦，不进入备份固化）', async () => {
    // 首投暂存闸（2026-11-20 补交叉校验）：不符的投递原要到开标 pass1 哈希闸才炸，供应商已失去现场补救窗口
    mockBidBackup.stageBackup.mockClear(); // 文件级共用 mock 不自动清空：只数本次投递的调用
    prisma.fileAsset.findUnique.mockResolvedValue({ id: 'fa-mine', key: 'v3-staging/x.outer', sha256: 'x'.repeat(64) });
    await expect(call()).rejects.toMatchObject({ response: { code: 'OUTER_HASH_MISMATCH' } });
    expect(mockBidBackup.stageBackup).not.toHaveBeenCalled();
  });

  test('I7：context.supplierId 与本人不符 → 400 ENVELOPE_CONTEXT_MISMATCH', async () => {
    prisma.caOperation.findUnique.mockResolvedValue({
      id: 'op-1', subjectId: 'sup-1', purpose: 'submit', status: 'PAYLOAD_READY',
      result: { canonical: JSON.stringify(mkEnvelope({ context: { supplierId: 'sup-OTHER' } })), canonicalSha256: 'c'.repeat(64) },
    });
    await expect(call()).rejects.toThrow(BadRequestException);
  });

  test('I2：op 已 COMMITTED（重放）→ 409 OPERATION_NOT_COMMITTABLE', async () => {
    prisma.caOperation.findUnique.mockResolvedValue({
      id: 'op-1', subjectId: 'sup-1', purpose: 'submit', status: 'COMMITTED',
      result: { canonical: JSON.stringify(mkEnvelope()), canonicalSha256: 'c'.repeat(64) },
    });
    await expect(call()).rejects.toThrow(ConflictException);
  });

  test('递交落 submittedIp：首投 create 分支（2026-12-07 投标情况留痕）', async () => {
    await call();
    expect(t.supplierBidSubmission.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'submitted', submittedIp: '192.0.2.10' }),
    }));
  });

  test('递交落 submittedIp：撤回重投 update 分支', async () => {
    // 撤回行 revision=1：重投信封 context 须为 revision=2 且 submissionId 指回本行（I7 交叉校验，否则到不了断言）
    prisma.caOperation.findUnique.mockResolvedValue({
      id: 'op-1', subjectId: 'sup-1', purpose: 'submit', status: 'PAYLOAD_READY',
      result: { canonical: JSON.stringify(mkEnvelope({ context: { revision: 2, submissionId: 'sub-1' } })), canonicalSha256: 'c'.repeat(64) },
    });
    t.supplierBidSubmission.findUnique.mockResolvedValue({ id: 'sub-1', revision: 1, status: 'withdrawn' });
    await call();
    expect(t.supplierBidSubmission.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'submitted', submittedIp: '192.0.2.10' }),
    }));
  });

  test('新投递禁止压缩包与非 PDF 标书：technical=.zip.outer → 400 BID_ARCHIVE_NOT_ALLOWED，.docx.outer → 400 BID_FILE_TYPE_NOT_ALLOWED（早于备份固化）', async () => {
    mockBidBackup.stageBackup.mockClear();
    prisma.fileAsset.findMany.mockResolvedValue([
      { id: 'fa-mine', uploaderId: 'user-1', category: 'bid_document', originalName: '完整标书.zip.outer' },
    ]);
    await expect(call()).rejects.toMatchObject({ response: { code: 'BID_ARCHIVE_NOT_ALLOWED' } });
    expect(mockBidBackup.stageBackup).not.toHaveBeenCalled();

    prisma.fileAsset.findMany.mockResolvedValue([
      { id: 'fa-mine', uploaderId: 'user-1', category: 'bid_document', originalName: '完整标书.docx.outer' },
    ]);
    await expect(call()).rejects.toMatchObject({ response: { code: 'BID_FILE_TYPE_NOT_ALLOWED' } });
    expect(mockBidBackup.stageBackup).not.toHaveBeenCalled();

    prisma.fileAsset.findMany.mockResolvedValue([
      { id: 'fa-mine', uploaderId: 'user-1', category: 'bid_document', originalName: '完整标书.pdf.outer' },
    ]);
    await expect(call()).resolves.toBeDefined();
  });

  describe('唱标字段配置防陈旧闸与盲标清理（2026-12-14）', () => {
    const CONFIG_WITH_DYN = {
      fields: [
        ...DEFAULT_OPENING_FIELDS,
        { key: 'projectManager', label: '项目经理', type: 'text' as const, required: true },
      ],
    };

    test('带匹配的 openingFieldConfigHash 提交成功，且事务内清零草稿 customFields 为 Prisma.JsonNull', async () => {
      const hash = computeOpeningFieldConfigHash({ openingFieldConfig: CONFIG_WITH_DYN });
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'proj-1', stage: 'SUBMIT', deadline: new Date(Date.now() + 86400000),
        procurementMethod: '公开招标', projectManagementItemId: null, bondRequired: false,
        openingFieldConfig: CONFIG_WITH_DYN,
      });
      t.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', deadline: null, openingFieldConfig: CONFIG_WITH_DYN });

      const res = await call({ openingFieldConfigHash: hash });
      expect(res).toEqual({ submissionId: 'sub-1', revision: 1 });
      expect(t.supplierBidSubmission.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          revision: 1,
          envelopeVersion: 'dual-v3',
          customFields: Prisma.JsonNull,
        }),
      }));
    });

    test('带陈旧 openingFieldConfigHash 提交 → 409 OPENING_FIELD_CONFIG_CHANGED，不暂存备份也不写版本', async () => {
      mockBidBackup.stageBackup.mockClear();
      const staleHash = computeOpeningFieldConfigHash(null);
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'proj-1', stage: 'SUBMIT', deadline: new Date(Date.now() + 86400000),
        procurementMethod: '公开招标', projectManagementItemId: null, bondRequired: false,
        openingFieldConfig: CONFIG_WITH_DYN,
      });
      t.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', deadline: null, openingFieldConfig: CONFIG_WITH_DYN });

      await expect(call({ openingFieldConfigHash: staleHash }))
        .rejects.toMatchObject({ response: { code: 'OPENING_FIELD_CONFIG_CHANGED' } });
      expect(mockBidBackup.stageBackup).not.toHaveBeenCalled();
      expect(t.submissionVersion.create).not.toHaveBeenCalled();
    });

    test('项目已配附加项但未传 openingFieldConfigHash → 409 OPENING_FIELD_CONFIG_CHANGED；仅默认 4 项省略则向后兼容放行', async () => {
      mockBidBackup.stageBackup.mockClear();
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'proj-1', stage: 'SUBMIT', deadline: new Date(Date.now() + 86400000),
        procurementMethod: '公开招标', projectManagementItemId: null, bondRequired: false,
        openingFieldConfig: CONFIG_WITH_DYN,
      });
      t.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', deadline: null, openingFieldConfig: CONFIG_WITH_DYN });

      await expect(call())
        .rejects.toMatchObject({ response: { code: 'OPENING_FIELD_CONFIG_CHANGED' } });
      expect(mockBidBackup.stageBackup).not.toHaveBeenCalled();

      // 仅默认 4 项（无附加项）省略 hash → 向后兼容放行
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'proj-1', stage: 'SUBMIT', deadline: new Date(Date.now() + 86400000),
        procurementMethod: '公开招标', projectManagementItemId: null, bondRequired: false,
        openingFieldConfig: null,
      });
      t.bidProject.findUnique.mockResolvedValue({ stage: 'SUBMIT', deadline: null, openingFieldConfig: null });
      const res = await call();
      expect(res).toEqual({ submissionId: 'sub-1', revision: 1 });
    });
  });
});
