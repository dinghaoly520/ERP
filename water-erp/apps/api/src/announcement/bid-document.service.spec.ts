import { BidDocumentService } from './bid-document.service';
import { Logger } from '@nestjs/common';

// 源键闸用例（文件末尾的 describe）：转换桩成「不转换」，读取轨换成可观测的桩
jest.mock('../common/office-to-pdf.util', () => ({ convertOfficeToPdf: jest.fn().mockResolvedValue(null) }));
jest.mock('../common/attachment-object-store', () => ({
  ...jest.requireActual('../common/attachment-object-store'),
  readAttachmentBuffer: jest.fn(),
}));
import { readAttachmentBuffer } from '../common/attachment-object-store';

/**
 * checkEligibility OPEN 公司隔离（2026-10-21 边界闭环）：
 * 「全库供应商可下载」收紧为「本公司库」——公告归属公司 ∈ 供应商 APPROVED SupplierCompanyLink；
 * 平台级公告（companyId null）仍全员；存量跨公司受邀行（BidSupplier）放行（受邀即授权）。
 */
describe('BidDocumentService — checkEligibility OPEN 公司隔离（2026-10-21）', () => {
  const mk = (prismaOverrides: Record<string, any> = {}) => {
    const prisma: any = {
      announcement: { findUnique: jest.fn() },
      supplierCompanyLink: { findMany: jest.fn().mockResolvedValue([]) },
      bidSupplier: { findFirst: jest.fn().mockResolvedValue(null) },
      ...prismaOverrides,
    };
    const svc: any = Object.create(BidDocumentService.prototype);
    svc.prisma = prisma;
    return { svc, prisma };
  };

  it('OPEN + 公告归属公司命中 APPROVED 归属 → eligible「公开下载」', async () => {
    const { svc, prisma } = mk();
    prisma.announcement.findUnique.mockResolvedValue({ companyId: 'co-A' });
    prisma.supplierCompanyLink.findMany.mockResolvedValue([{ companyId: 'co-A' }]);
    await expect(svc.checkEligibility({ accessScope: 'OPEN', announcementId: 'a1' }, 's1'))
      .resolves.toEqual({ eligible: true, reason: '公开下载' });
  });

  it('OPEN + 他司公告且无归属/无受邀 → 拒绝（reason 指引归属口径）', async () => {
    const { svc, prisma } = mk();
    prisma.announcement.findUnique.mockResolvedValue({ companyId: 'co-B' });
    await expect(svc.checkEligibility({ accessScope: 'OPEN', announcementId: 'a1' }, 's1'))
      .resolves.toMatchObject({ eligible: false });
  });

  it('OPEN + 平台级公告（companyId null）→ 全员放行', async () => {
    const { svc, prisma } = mk();
    prisma.announcement.findUnique.mockResolvedValue({ companyId: null });
    await expect(svc.checkEligibility({ accessScope: 'OPEN', announcementId: 'a1' }, 's1'))
      .resolves.toEqual({ eligible: true, reason: '公开下载' });
  });

  it('OPEN + 他司公告 + 存量跨公司受邀行 → 放行（受邀即授权）', async () => {
    const { svc, prisma } = mk();
    prisma.announcement.findUnique.mockResolvedValue({ companyId: 'co-B' });
    prisma.bidSupplier.findFirst.mockResolvedValue({ id: 'bs1' });
    await expect(svc.checkEligibility({ accessScope: 'OPEN', announcementId: 'a1', bidProjectId: 'p1' }, 's1'))
      .resolves.toEqual({ eligible: true, reason: '受邀参与本项目' });
  });

  it('INVITED 分支不受影响（受邀名单判定照旧）', async () => {
    const { svc, prisma } = mk();
    prisma.bidDocumentAccess = { findUnique: jest.fn().mockResolvedValue({ eligible: true }) };
    await expect(svc.checkEligibility({ accessScope: 'INVITED', announcementId: 'a1', id: 'd1' }, 's1'))
      .resolves.toMatchObject({ eligible: true });
  });
});

/**
 * 下载方式治理（2026-11-05 用户裁定）：
 * - 解密下载真实闸门——密码存 announcement.metadata.downloadPassword，配置了即须校验
 *   （原 DESIGNATED 条件是历史死口径）；供应商端只回 needPassword 布尔。
 * - 付费下载暂不支持——requirePayment=true 新开一律 400。
 * - free 显式下发清密码；downloadMode 不传（旧客户端/向导）不动既有密码。
 */
describe('BidDocumentService — 下载方式治理（2026-11-05）', () => {
  const { Readable } = require('node:stream');
  const { encryptBuffer } = require('./bid-document.crypto');
  const { wrapKey } = require('../common/crypto/envelope-crypto');

  const mk = (prismaOverrides: Record<string, any> = {}) => {
    const prisma: any = {
      announcement: { findUnique: jest.fn().mockResolvedValue({ metadata: {} }), update: jest.fn().mockResolvedValue({}) },
      bidDocument: { findUnique: jest.fn(), update: jest.fn().mockResolvedValue({}) },
      bidDocumentAccess: { findUnique: jest.fn().mockResolvedValue(null), updateMany: jest.fn(), upsert: jest.fn() },
      supplierCompanyLink: { findMany: jest.fn().mockResolvedValue([]) },
      bidSupplier: { findFirst: jest.fn().mockResolvedValue(null) },
      fileAsset: { findUnique: jest.fn() },
      $transaction: jest.fn().mockResolvedValue([]),
      ...prismaOverrides,
    };
    const svc: any = Object.create(BidDocumentService.prototype);
    svc.prisma = prisma;
    return { svc, prisma };
  };

  const DOC_FULL = {
    id: 'd1', announcementId: 'a1', title: 't', accessScope: 'OPEN', requirePayment: false, price: null,
    bidProjectId: null, downloadCount: 0,
    fileAsset: { id: 'f1', originalName: 'a.pdf', size: 1, mimeType: 'application/pdf' },
    announcement: { metadata: {} },
    accesses: [],
  };

  it('updateConfig encrypted → 密码写入 metadata（合并保留其他键，不整列覆盖）', async () => {
    const { svc, prisma } = mk();
    prisma.bidDocument.findUnique.mockResolvedValue({ ...DOC_FULL });
    prisma.announcement.findUnique.mockResolvedValue({ metadata: { aiSummary: '保留我' } });
    await svc.updateConfig('a1', { downloadMode: 'encrypted', downloadPassword: '285913' });
    expect(prisma.announcement.update).toHaveBeenCalledWith({
      where: { id: 'a1' },
      data: { metadata: { aiSummary: '保留我', downloadPassword: '285913' } },
    });
  });

  it('updateConfig free → 清除密码（merge 写，保留其余键）', async () => {
    const { svc, prisma } = mk();
    prisma.bidDocument.findUnique.mockResolvedValue({ ...DOC_FULL });
    prisma.announcement.findUnique.mockResolvedValue({ metadata: { aiSummary: '保留我', downloadPassword: 'old' } });
    await svc.updateConfig('a1', { downloadMode: 'free' });
    expect(prisma.announcement.update).toHaveBeenCalledWith({
      where: { id: 'a1' },
      data: { metadata: { aiSummary: '保留我' } },
    });
  });

  it('updateConfig 不传 downloadMode → 不动密码（向导/旧客户端只改 scope 不误清）', async () => {
    const { svc, prisma } = mk();
    prisma.bidDocument.findUnique.mockResolvedValue({ ...DOC_FULL });
    await svc.updateConfig('a1', { accessScope: 'OPEN' });
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });

  it('付费暂不支持：requirePayment=true → 400 PAID_NOT_SUPPORTED（upload 与 updateConfig 双闸）', async () => {
    const { svc, prisma } = mk();
    prisma.bidDocument.findUnique.mockResolvedValue({ ...DOC_FULL });
    await expect(svc.updateConfig('a1', { requirePayment: true })).rejects.toMatchObject({
      status: 400, response: { code: 'PAID_NOT_SUPPORTED' },
    });
  });

  it('encrypted 缺密码/密码过短 → 400 PASSWORD_REQUIRED', async () => {
    const { svc, prisma } = mk();
    prisma.bidDocument.findUnique.mockResolvedValue({ ...DOC_FULL });
    await expect(svc.updateConfig('a1', { downloadMode: 'encrypted' })).rejects.toMatchObject({
      status: 400, response: { code: 'PASSWORD_REQUIRED' },
    });
    await expect(svc.updateConfig('a1', { downloadMode: 'encrypted', downloadPassword: '12' })).rejects.toMatchObject({
      status: 400, response: { code: 'PASSWORD_REQUIRED' },
    });
  });

  it('getForSupplier：metadata 有密码 → needPassword=true、canDownload=false（模式驱动，DESIGNATED 死口径已废）', async () => {
    const { svc, prisma } = mk();
    prisma.bidDocument.findUnique.mockResolvedValue({
      id: 'd1', announcementId: 'a1', title: 't', accessScope: 'OPEN', requirePayment: false, price: null, fileAssetId: 'f1',
      announcement: { id: 'a1', title: 't', type: 'BID_NOTICE', status: 'PUBLISHED', metadata: { downloadPassword: '285913' } },
    });
    prisma.fileAsset.findUnique.mockResolvedValue({ size: 10 });
    const r = await svc.getForSupplier('a1', 's1');
    expect(r.needPassword).toBe(true);
    expect(r.canDownload).toBe(false);
  });

  it('downloadForSupplier：密码错误 → 403 WRONG_PASSWORD；密码正确 → 解密放行', async () => {
    const prevSecret = process.env.KMS_SECRET;
    process.env.KMS_SECRET = 'spec-kms-secret-0123456789abcdef-2026';
    const { svc, prisma } = mk();
    const { ciphertext, decryptKey } = encryptBuffer(Buffer.from('DOC-PLAIN'));
    const minioMod = require('../upload/minio.client');
    const getObjectSpy = jest.spyOn(minioMod.minioClient, 'getObject')
      .mockResolvedValue(Readable.from([ciphertext]) as any);
    prisma.bidDocument.findUnique.mockResolvedValue({
      id: 'd1', announcementId: 'a1', accessScope: 'OPEN', requirePayment: false, decryptKey: wrapKey(decryptKey, process.env.KMS_SECRET),
      fileAsset: { key: 'k', originalName: '标书.pdf', mimeType: 'application/pdf' },
      announcement: { metadata: { downloadPassword: '285913' } },
    });
    try {
      await expect(svc.downloadForSupplier('a1', 's1', '000000')).rejects.toMatchObject({
        status: 403, response: { code: 'WRONG_PASSWORD' },
      });
      await expect(svc.downloadForSupplier('a1', 's1')).rejects.toMatchObject({
        status: 403, response: { code: 'WRONG_PASSWORD' },
      });
      const ok = await svc.downloadForSupplier('a1', 's1', '285913');
      expect(ok.buffer.toString()).toBe('DOC-PLAIN');
      expect(ok.fileName).toBe('标书.pdf');
    } finally {
      getObjectSpy.mockRestore();
      if (prevSecret === undefined) delete process.env.KMS_SECRET; else process.env.KMS_SECRET = prevSecret;
    }
  });

  describe('downloadForSupplier — 公告轨下载落名册（三门户审查 P1-3，2026-11-19）', () => {
    const setupDoc = (prisma: any, bidProjectId: string | null) => {
      const prevSecret = process.env.KMS_SECRET;
      process.env.KMS_SECRET = prevSecret ?? 'spec-kms-secret-0123456789abcdef-2026';
      const { ciphertext, decryptKey } = encryptBuffer(Buffer.from('DOC-PLAIN'));
      const getObjectSpy = jest.spyOn(require('../upload/minio.client').minioClient, 'getObject')
        .mockResolvedValue(Readable.from([ciphertext]) as any);
      prisma.bidDocument.findUnique.mockResolvedValue({
        id: 'd1', announcementId: 'a1', accessScope: 'OPEN', requirePayment: false, bidProjectId,
        decryptKey: wrapKey(decryptKey, process.env.KMS_SECRET),
        fileAsset: { key: 'k', originalName: '标书.pdf', mimeType: 'application/pdf' },
        announcement: { metadata: {} },
      });
      return { getObjectSpy, restore: () => { getObjectSpy.mockRestore(); if (prevSecret === undefined) delete process.env.KMS_SECRET; else process.env.KMS_SECRET = prevSecret; } };
    };

    it('doc 挂项目 → 落名册 downloadStatus=已下载（upsert 键=projectId+supplierName——澄清提问/澄清文件闸与延时开标通知收件面均读此名册）', async () => {
      const { svc, prisma } = mk({
        supplier: { findUnique: jest.fn().mockResolvedValue({ name: '供应商甲' }) },
        bidSupplier: { findFirst: jest.fn().mockResolvedValue(null), upsert: jest.fn().mockResolvedValue({}) },
      });
      const { restore } = setupDoc(prisma, 'bp-1');
      try {
        await svc.downloadForSupplier('a1', 's-1');
        expect(prisma.bidSupplier.upsert).toHaveBeenCalledWith(expect.objectContaining({
          where: { projectId_supplierName: { projectId: 'bp-1', supplierName: '供应商甲' } },
          update: expect.objectContaining({ downloadStatus: '已下载' }),
          create: expect.objectContaining({ projectId: 'bp-1', supplierId: 's-1', supplierName: '供应商甲', downloadStatus: '已下载' }),
        }));
      } finally { restore(); }
    });

    it('下载计数 upsert 落 lastDownloadIp（2026-12-07 投标情况留痕——update/create 两分支同源）', async () => {
      const { svc, prisma } = mk({
        supplier: { findUnique: jest.fn().mockResolvedValue({ name: '供应商甲' }) },
        bidSupplier: { findFirst: jest.fn().mockResolvedValue(null), upsert: jest.fn().mockResolvedValue({}) },
      });
      const { restore } = setupDoc(prisma, null);
      try {
        await svc.downloadForSupplier('a1', 's-1', undefined, '203.0.113.9');
        expect(prisma.bidDocumentAccess.upsert).toHaveBeenCalledWith(expect.objectContaining({
          where: { documentId_supplierId: { documentId: 'd1', supplierId: 's-1' } },
          update: expect.objectContaining({ lastDownloadIp: '203.0.113.9' }),
          create: expect.objectContaining({ lastDownloadIp: '203.0.113.9' }),
        }));
      } finally { restore(); }
    });

    it('doc 无 bidProjectId（公告未联动建项/已解关联）→ 不写名册（增量下载计数照常）', async () => {
      const { svc, prisma } = mk({
        supplier: { findUnique: jest.fn().mockResolvedValue({ name: '供应商甲' }) },
        bidSupplier: { findFirst: jest.fn().mockResolvedValue(null), upsert: jest.fn().mockResolvedValue({}) },
      });
      const { restore } = setupDoc(prisma, null);
      try {
        await svc.downloadForSupplier('a1', 's-1');
        expect(prisma.bidSupplier.upsert).not.toHaveBeenCalled();
      } finally { restore(); }
    });

    it('名册写失败静默（镜像谈判轨 markNegotiationDownloaded 口径——留痕失败不影响已送出的文件）', async () => {
      const { svc, prisma } = mk({
        supplier: { findUnique: jest.fn().mockResolvedValue({ name: '供应商甲' }) },
        bidSupplier: { findFirst: jest.fn().mockResolvedValue(null), upsert: jest.fn().mockRejectedValue(new Error('db down')) },
      });
      const { restore } = setupDoc(prisma, 'bp-1');
      try {
        await expect(svc.downloadForSupplier('a1', 's-1')).resolves.toMatchObject({ fileName: '标书.pdf' });
      } finally { restore(); }
    });
  });

  it('getForManagement：回显 downloadMode/downloadPassword（管理端自设需线下告知）', async () => {
    const { svc, prisma } = mk();
    prisma.bidDocument.findUnique.mockResolvedValue({
      id: 'd1', announcementId: 'a1', title: 't', accessScope: 'OPEN', requirePayment: false, price: null,
      bidProjectId: null, downloadCount: 0, fileAsset: { id: 'f1', originalName: 'a.pdf', size: 1, mimeType: 'application/pdf' },
      announcement: { metadata: { downloadPassword: '285913' } },
      accesses: [],
    });
    const r = await svc.getForManagement('a1');
    expect(r.downloadMode).toBe('encrypted');
    expect(r.downloadPassword).toBe('285913');
  });
});

/** 稳健性收口（2026-11-05 全方位复查）：密码生命周期与残留 */
describe('BidDocumentService — 下载密码残留清理', () => {
  const { Readable } = require('node:stream');

  const mk = (prismaOverrides: Record<string, any> = {}) => {
    const prisma: any = {
      announcement: { findUnique: jest.fn().mockResolvedValue({ metadata: { downloadPassword: 'OLD' } }), update: jest.fn().mockResolvedValue({}) },
      bidDocument: { findUnique: jest.fn(), update: jest.fn().mockResolvedValue({}), delete: jest.fn().mockResolvedValue({}), create: jest.fn().mockResolvedValue({ id: 'd1' }) },
      bidDocumentAccess: { findUnique: jest.fn().mockResolvedValue(null), updateMany: jest.fn(), upsert: jest.fn() },
      supplierCompanyLink: { findMany: jest.fn().mockResolvedValue([]) },
      bidSupplier: { findFirst: jest.fn().mockResolvedValue(null) },
      fileAsset: { findUnique: jest.fn(), create: jest.fn().mockResolvedValue({ id: 'f1' }), delete: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn().mockResolvedValue([]),
      ...prismaOverrides,
    };
    const svc: any = Object.create(BidDocumentService.prototype);
    svc.prisma = prisma;
    return { svc, prisma };
  };

  it('remove()：删除采购文件时清残留密码——防重建（免费）后仍要求旧密码', async () => {
    const { svc, prisma } = mk();
    prisma.bidDocument.findUnique.mockResolvedValue({ id: 'd1', fileAssetId: 'f1' });
    prisma.fileAsset.findUnique.mockResolvedValue({ id: 'f1', key: 'k' });
    const minioMod = require('../upload/minio.client');
    const rmSpy = jest.spyOn(minioMod.minioClient, 'removeObject').mockResolvedValue({} as any);
    try {
      await svc.remove('a1');
      expect(prisma.announcement.update).toHaveBeenCalledWith({
        where: { id: 'a1' },
        data: { metadata: {} },
      });
    } finally { rmSpy.mockRestore(); }
  });

  it('upload() 免费（或不传 downloadMode）：清残留密码，不静默继承旧加密', async () => {
    const { svc, prisma } = mk();
    // upload() 走 envelope-crypto 包 key，须有 KMS_SECRET——同文件 165 行起的助手同款存/设/还，
    // 别依赖环境里碰巧有 .env（无 .env 的 runner 上 wrapKey 直接抛「KMS_SECRET is not configured」）
    const prevSecret = process.env.KMS_SECRET;
    process.env.KMS_SECRET = prevSecret ?? 'spec-kms-secret-0123456789abcdef-2026';
    prisma.announcement.findUnique.mockResolvedValue({ id: 'a1', type: 'BID_NOTICE', metadata: { downloadPassword: 'OLD' } });
    prisma.bidDocument.findUnique.mockResolvedValue(null); // 无既有 doc
    const { encryptBuffer } = require('./bid-document.crypto');
    const { wrapKey } = require('../common/crypto/envelope-crypto');
    // 全局 mock：encryptBuffer 返回固定密文/密钥（见文件顶部 jest.mock）
    const minioMod = require('../upload/minio.client');
    const putSpy = jest.spyOn(minioMod.minioClient, 'putObject').mockResolvedValue({} as any);
    try {
      await svc.upload('a1', { buffer: Buffer.from('x'), originalname: 'a.pdf', mimetype: 'application/pdf' } as any, { accessScope: 'OPEN', requirePayment: false }, 'u1');
      expect(prisma.announcement.update).toHaveBeenCalledWith({
        where: { id: 'a1' },
        data: { metadata: {} },
      });
    } finally {
      putSpy.mockRestore();
      if (prevSecret === undefined) delete process.env.KMS_SECRET; else process.env.KMS_SECRET = prevSecret;
    }
  });
});

describe('BidDocumentService — attachFromObject 源键闸（审计 P1-2 后半）', () => {
  const readBuffer = readAttachmentBuffer as jest.Mock;
  const minioMod = require('../upload/minio.client');
  let getSpy: jest.SpyInstance;
  let putSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;

  const mk = () => {
    const prisma: any = {
      announcement: { findUnique: jest.fn().mockResolvedValue({ id: 'a1', type: 'BID_NOTICE' }) },
      bidDocument: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 'd1' }) },
      fileAsset: { create: jest.fn().mockResolvedValue({ id: 'f1' }) },
    };
    const svc: any = Object.create(BidDocumentService.prototype);
    svc.prisma = prisma;
    // Object.create 不跑构造函数，类字段 logger 是 undefined；attachFromObject 成功路径会打日志
    svc.logger = { log: jest.fn(), warn: jest.fn() };
    return { svc, prisma };
  };

  beforeEach(() => {
    readBuffer.mockReset();
    // 对象存储全程打桩：这些用例只证明「有没有走到读写」，不真连开发环境的 MinIO
    getSpy = jest.spyOn(minioMod.minioClient, 'getObject').mockRejectedValue(new Error('unexpected getObject'));
    putSpy = jest.spyOn(minioMod.minioClient, 'putObject').mockResolvedValue({} as any);
    // 被拒的键会打真实警告：接住它，不让输出变脏
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => { getSpy.mockRestore(); putSpy.mockRestore(); warnSpy.mockRestore(); });

  it.each(['../../.env', '/proc/self/environ', 'knowledge/x', 'sealed-backup/k'])
  ('键 %s 不在 PMI 前缀 → 400 FORBIDDEN_SOURCE_KEY，不读任何存储', async (objectKey) => {
    const { svc, prisma } = mk();
    await expect(svc.attachFromObject('a1', { objectKey }))
      .rejects.toMatchObject({ response: { code: 'FORBIDDEN_SOURCE_KEY' } });
    expect(readBuffer).not.toHaveBeenCalled();
    expect(getSpy).not.toHaveBeenCalled();
    expect(prisma.fileAsset.create).not.toHaveBeenCalled();
  });

  it('前缀合法但含 .. 段 → 400 INVALID_OBJECT_KEY，不读任何存储', async () => {
    const { svc } = mk();
    await expect(svc.attachFromObject('a1', { objectKey: 'project-management/../../../etc/passwd' }))
      .rejects.toMatchObject({ response: { code: 'INVALID_OBJECT_KEY' } });
    expect(readBuffer).not.toHaveBeenCalled();
  });

  it('合法键：只经 readAttachmentBuffer 读取，不再按任意键直读对象存储', async () => {
    const prevSecret = process.env.KMS_SECRET;
    process.env.KMS_SECRET = prevSecret ?? 'spec-kms-secret-0123456789abcdef-2026';
    const { svc, prisma } = mk();
    readBuffer.mockResolvedValue(Buffer.from('docx-bytes'));
    try {
      await svc.attachFromObject('a1', {
        objectKey: 'project-management/1732452000000-tender-document-x.pdf',
        fileName: 'x.pdf', mimeType: 'application/pdf', title: 'x',
      });
      expect(readBuffer).toHaveBeenCalledWith('project-management/1732452000000-tender-document-x.pdf');
      expect(getSpy).not.toHaveBeenCalled();
      expect(prisma.fileAsset.create).toHaveBeenCalledTimes(1);
    } finally {
      if (prevSecret === undefined) delete process.env.KMS_SECRET; else process.env.KMS_SECRET = prevSecret;
    }
  });

  it('合法键但文件不存在 → 400 SOURCE_NOT_FOUND，不建文件记录、不写对象存储', async () => {
    const { svc, prisma } = mk();
    readBuffer.mockResolvedValue(null);
    await expect(svc.attachFromObject('a1', { objectKey: 'project-management/missing.pdf' }))
      .rejects.toMatchObject({ response: { code: 'SOURCE_NOT_FOUND' } });
    expect(prisma.fileAsset.create).not.toHaveBeenCalled();
    expect(putSpy).not.toHaveBeenCalled();
  });
});

// 2026-12-18 拟参与稳健口径配套：编辑面删除后重新上传（upload）建出的 OPEN 文件行
// bidProjectId 此前恒 null——拟参与按钮（按项目查 OPEN 文件行）随之断链。upload 现按公告
// relatedProjectCode 回填项目关联（best-effort，失败仅告警）；attachFromObject（变更公告
// 换源等不经 syncBidProject 的路径）同款回填。
describe('BidDocumentService — upload/attachFromObject 项目关联回填（2026-12-18）', () => {
  const minioMod = require('../upload/minio.client');
  const readBuffer = readAttachmentBuffer as jest.Mock;
  let putSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  let kmsPrev: string | undefined;

  const mk = (prismaOverrides: Record<string, any> = {}, docOver: Record<string, any> = {}) => {
    const doc = { id: 'doc-1', bidProjectId: null, accessScope: 'OPEN', ...docOver };
    const prisma: any = {
      announcement: {
        findUnique: jest.fn().mockResolvedValue({ id: 'a1', type: 'BID_NOTICE', relatedProjectCode: 'TP-1' }),
        update: jest.fn(),
      },
      bidDocument: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(doc),
        update: jest.fn(),
      },
      fileAsset: { create: jest.fn().mockResolvedValue({ id: 'fa-1' }) },
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue(null) },
      bidProject: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
      bidDocumentAccess: { updateMany: jest.fn() },
      ...prismaOverrides,
    };
    const svc: any = Object.create(BidDocumentService.prototype);
    svc.prisma = prisma;
    svc.logger = { log: jest.fn(), warn: jest.fn() };
    svc.getForManagement = jest.fn().mockResolvedValue({ id: 'doc-1' });
    return { svc, prisma, doc };
  };
  const pdfFile = { fieldname: 'file', originalname: '采购文件.pdf', encoding: '7bit', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-1.4 fake'), size: 20 } as unknown as Express.Multer.File;

  beforeAll(() => {
    kmsPrev = process.env.KMS_SECRET;
    process.env.KMS_SECRET = kmsPrev ?? 'spec-kms-secret-0123456789abcdef-2026';
  });
  afterAll(() => { if (kmsPrev === undefined) delete process.env.KMS_SECRET; else process.env.KMS_SECRET = kmsPrev; });
  beforeEach(() => {
    readBuffer.mockReset();
    putSpy = jest.spyOn(minioMod.minioClient, 'putObject').mockResolvedValue({} as any);
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => { putSpy.mockRestore(); warnSpy.mockRestore(); });

  it('OPEN 上传：公告业务编号命中 PMI 当前轮 → 回填 bidProjectId（编辑面换文件不再断链）', async () => {
    const { svc, prisma } = mk({
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue({ id: 'pm-1', currentRound: 2 }) },
      bidProject: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue({ id: 'p-round2' }),
      },
    });
    await svc.upload('a1', pdfFile, { accessScope: 'OPEN' }, 'u1');
    expect(prisma.bidProject.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { projectManagementItemId: 'pm-1', round: 2 },
    }));
    expect(prisma.bidDocument.update).toHaveBeenCalledWith({ where: { id: 'doc-1' }, data: { bidProjectId: 'p-round2' } });
  });

  it('OPEN 上传：PMI miss → 按 BidProject 编号直找回填（直建项目公告回写内部编号）', async () => {
    const { svc, prisma } = mk({
      bidProject: { findUnique: jest.fn().mockResolvedValue({ id: 'p-direct' }), findFirst: jest.fn().mockResolvedValue(null) },
    });
    await svc.upload('a1', pdfFile, { accessScope: 'OPEN' }, 'u1');
    expect(prisma.bidProject.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { projectCode: 'TP-1' } }));
    expect(prisma.bidDocument.update).toHaveBeenCalledWith({ where: { id: 'doc-1' }, data: { bidProjectId: 'p-direct' } });
  });

  it('解析不到项目 → 行保持 bidProjectId=null、上传不受影响（best-effort 不阻断）', async () => {
    const { svc, prisma } = mk();
    await expect(svc.upload('a1', pdfFile, { accessScope: 'OPEN' }, 'u1')).resolves.toEqual({ id: 'doc-1' });
    expect(prisma.bidDocument.update).not.toHaveBeenCalled();
  });

  it('INVITED 显式带 bidProjectId → 沿用调用方指定、不触发回填', async () => {
    const { svc, prisma } = mk({}, { bidProjectId: 'p-x', accessScope: 'INVITED' });
    await svc.upload('a1', pdfFile, { accessScope: 'INVITED', bidProjectId: 'p-x', allowedSupplierIds: [] }, 'u1');
    expect(prisma.projectManagementItem.findUnique).not.toHaveBeenCalled();
    expect(prisma.bidDocument.update).not.toHaveBeenCalled();
  });

  it('attachFromObject（变更公告换源等不经 syncBidProject 的路径）：建行后同样回填', async () => {
    readBuffer.mockResolvedValue(Buffer.from('docx-bytes'));
    const { svc, prisma } = mk(
      {
        announcement: { findUnique: jest.fn().mockResolvedValue({ id: 'a1', type: 'CHANGE_NOTICE', relatedProjectCode: 'TP-1' }), update: jest.fn() },
        projectManagementItem: { findUnique: jest.fn().mockResolvedValue({ id: 'pm-1', currentRound: 1 }) },
        bidProject: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue({ id: 'p-1' }) },
      },
    );
    await svc.attachFromObject('a1', { objectKey: 'project-management/1732452000000-tender-document-x.pdf', fileName: 'x.pdf', mimeType: 'application/pdf', title: 'x' });
    expect(prisma.bidDocument.update).toHaveBeenCalledWith({ where: { id: 'doc-1' }, data: { bidProjectId: 'p-1' } });
  });
});
