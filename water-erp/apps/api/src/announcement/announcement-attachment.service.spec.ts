/**
 * 公告向导「引用采购文件」双轨回退（2026-11-20 终审 I4）：
 * attachFromObject 源读取从「纯本地 access+readFile」改为 readAttachmentBuffer
 * （本地→MinIO 副本），recreate 后引用流程复活；双失仍 404 SOURCE_NOT_FOUND。
 */
import { validateSync } from 'class-validator';
import { PassThrough, Readable } from 'node:stream';
import { AddAnnouncementAttachmentDto } from './dto/add-attachment.dto';
import { AnnouncementAttachmentService } from './announcement-attachment.service';
import { AttachFromObjectDto } from './dto/attach-from-object.dto';
import { readAttachmentBuffer } from '../common/attachment-object-store';
import { minioClient } from '../upload/minio.client';

jest.mock('../common/attachment-object-store', () => ({
  readAttachmentBuffer: jest.fn(),
  writeAttachmentCopy: jest.fn(),
  removeAttachmentCopy: jest.fn(),
}));
jest.mock('../upload/minio.client', () => ({
  minioClient: {
    putObject: jest.fn(),
    getObject: jest.fn(),
    getPartialObject: jest.fn(),
    statObject: jest.fn(),
    removeObject: jest.fn(),
  },
  MINIO_BUCKET: 'test-bucket',
}));

const makeService = () =>
  new AnnouncementAttachmentService({
    announcement: { findUnique: jest.fn().mockResolvedValue({ id: 'ann-1' }) },
    fileAsset: { create: jest.fn().mockResolvedValue({ id: 'fa-1' }) },
    announcementAttachment: { create: jest.fn().mockResolvedValue({ id: 'aa-1', fileAssetId: 'fa-1' }) },
  } as never);

/** 收编、删除、下载用例共用的构造器：fileAsset.findUnique 带不带 _count 回不同的结果 */
const NO_REFS = { announcementAttachments: 0, bidDocuments: 0, chatMessages: 0, expertMemos: 0 };

function buildService(opts: {
  asset?: Record<string, unknown> | null;
  refs?: Partial<typeof NO_REFS>;
  archiveMeta?: { id: string } | null;
} = {}) {
  const prisma = {
    announcement: { findUnique: jest.fn().mockResolvedValue({ id: 'ann-1' }) },
    fileAsset: {
      findUnique: jest.fn().mockImplementation((args: any) =>
        args?.select?._count
          ? Promise.resolve({ _count: { ...NO_REFS, ...opts.refs }, archiveMeta: opts.archiveMeta ?? null })
          : Promise.resolve(
              opts.asset === undefined
                ? { id: 'fa-1', category: 'announcement', uploaderId: 'u-1', originalName: '原文件名.pdf' }
                : opts.asset,
            )),
      create: jest.fn().mockResolvedValue({ id: 'fa-new' }),
      delete: jest.fn().mockResolvedValue({}),
    },
    announcementAttachment: {
      findUnique: jest.fn(),
      create: jest.fn().mockResolvedValue({ id: 'aa-1' }),
      delete: jest.fn().mockResolvedValue({}),
    },
  };
  return { svc: new AnnouncementAttachmentService(prisma as never), prisma };
}

const DTO = { objectKey: 'project-management/600-x-采购文件.docx', fileName: '采购文件.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };

describe('AnnouncementAttachmentService attachFromObject 双轨回退', () => {
  const readBufferMock = readAttachmentBuffer as unknown as jest.Mock;

  beforeEach(() => {
    readBufferMock.mockReset();
    (minioClient.putObject as jest.Mock).mockReset();
  });

  const DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('[Content_Types].xml'), Buffer.from('word/document.xml')]);

  it('本地 miss + MinIO 副本命中 → 引用成功（putObject + 落 FileAsset/AnnouncementAttachment）', async () => {
    readBufferMock.mockResolvedValue(DOCX);
    const svc = makeService();

    const out = await svc.attachFromObject('ann-1', DTO, 'u-1');

    expect(minioClient.putObject).toHaveBeenCalledWith(
      'test-bucket',
      expect.stringMatching(/^uploads\/\d{4}-\d{2}-\d{2}\/.+\.docx$/),
      DOCX,
      DOCX.length,
      expect.objectContaining({ 'Content-Type': DTO.mimeType }),
    );
    expect(out).toMatchObject({ id: 'aa-1' });
  });

  it('两轨皆失 → 404 SOURCE_NOT_FOUND（既有语义保留）', async () => {
    readBufferMock.mockResolvedValue(null);
    const svc = makeService();

    await expect(svc.attachFromObject('ann-1', DTO, 'u-1'))
      .rejects.toMatchObject({ response: { code: 'SOURCE_NOT_FOUND' } });
    expect(minioClient.putObject).not.toHaveBeenCalled();
  });
});

describe('AttachFromObjectDto — I-1 键正则', () => {
  const mk = (objectKey: string) => {
    const dto = new AttachFromObjectDto();
    dto.objectKey = objectKey;
    return validateSync(dto);
  };

  it('合法 PMI 键通过（明文中文/URL 编码两形态）；穿越/绝对路径/空格/空串拒绝', () => {
    expect(mk('project-management/1750000000-x-%E6%96%87.pdf')).toHaveLength(0);
    expect(mk('project-management/1750000000-x-采购文件.pdf')).toHaveLength(0);
    expect(mk('../../../../etc/passwd')).not.toHaveLength(0);
    expect(mk('/etc/passwd')).not.toHaveLength(0);
    expect(mk('a b/c')).not.toHaveLength(0);
    expect(mk('')).not.toHaveLength(0);
  });
});

describe('AnnouncementAttachmentService.attachFromObject — I-1 引用源白名单（2026-11-23 增量审查）', () => {
  const readBufferMock = readAttachmentBuffer as unknown as jest.Mock;

  beforeEach(() => { readBufferMock.mockReset(); });

  it('v3-staging 密文键 → 400 FORBIDDEN_SOURCE_KEY，不触读取（挡复制挂公告公开披露链）', async () => {
    const svc = makeService();
    await expect(svc.attachFromObject('ann-1', { objectKey: 'v3-staging/p1/s1/x.outer' } as never, 'u-1'))
      .rejects.toMatchObject({ response: { code: 'FORBIDDEN_SOURCE_KEY' } });
    expect(readBufferMock).not.toHaveBeenCalled();
  });

  it('签字包/回流包/任意非 PMI 前缀同拒（白名单制默认拒）', async () => {
    const svc = makeService();
    for (const objectKey of ['bid-sign-packet/p1.pdf', 'sealed-backup/x', 'uploads/2026/x.pdf']) {
      await expect(svc.attachFromObject('ann-1', { objectKey } as never, 'u-1'))
        .rejects.toMatchObject({ response: { code: 'FORBIDDEN_SOURCE_KEY' } });
    }
  });

  it('project-management/ 合法键放行至读取轨（既有引用流程不回归）', async () => {
    readBufferMock.mockResolvedValue(Buffer.from('x'));
    const svc = makeService();
    try {
      await svc.attachFromObject('ann-1', DTO, 'u-1');
    } catch {
      /* 后续 minio 断言细节归既有用例——此处只断言读取轨被触达 */
    }
    expect(readBufferMock).toHaveBeenCalledWith(DTO.objectKey);
  });
});

describe('AnnouncementAttachmentService.add — 挂载收编（审计第 5 处）', () => {
  it('本人上传、未被引用的公告类目文件 → 建挂载；标题为空时回落原文件名', async () => {
    const { svc, prisma } = buildService();
    await expect(svc.add('ann-1', 'fa-1', '', 'u-1')).resolves.toMatchObject({ id: 'aa-1' });
    expect(prisma.announcementAttachment.create).toHaveBeenCalledWith({
      data: { announcementId: 'ann-1', fileAssetId: 'fa-1', title: '原文件名.pdf' },
      include: { fileAsset: { select: { id: true, originalName: true, size: true, mimeType: true } } },
    });
  });

  it.each([
    ['非公告类目', { category: 'bid_evaluation_handover', uploaderId: 'u-1' }, {}],
    ['他人上传', { category: 'announcement', uploaderId: 'u-2' }, {}],
    ['已被别的公告引用', { category: 'announcement', uploaderId: 'u-1' }, { announcementAttachments: 1 }],
    ['已被招标文件引用', { category: 'announcement', uploaderId: 'u-1' }, { bidDocuments: 1 }],
  ])('%s → 400 ATTACHMENT_ASSET_NOT_ADOPTABLE，不建挂载', async (_name, asset, refs) => {
    const { svc, prisma } = buildService({ asset, refs });
    await expect(svc.add('ann-1', 'fa-1', '', 'u-1')).rejects.toMatchObject({
      status: 400,
      response: { code: 'ATTACHMENT_ASSET_NOT_ADOPTABLE' },
    });
    expect(prisma.announcementAttachment.create).not.toHaveBeenCalled();
  });

  it('已有归档记录的文件 → 同样不能挂载', async () => {
    const { svc } = buildService({ archiveMeta: { id: 'arc-1' } });
    await expect(svc.add('ann-1', 'fa-1', '', 'u-1')).rejects.toMatchObject({
      response: { code: 'ATTACHMENT_ASSET_NOT_ADOPTABLE' },
    });
  });

  it('文件记录不存在 → 404 FILE_NOT_FOUND（既有语义不变）', async () => {
    const { svc, prisma } = buildService({ asset: null });
    await expect(svc.add('ann-1', 'nope', '', 'u-1')).rejects.toMatchObject({
      status: 404,
      response: { code: 'FILE_NOT_FOUND' },
    });
    expect(prisma.announcementAttachment.create).not.toHaveBeenCalled();
  });

  it('预检通过但建行撞唯一约束（并发挂同一文件）：回 400，不透出 500', async () => {
    const { svc, prisma } = buildService();
    (prisma.announcementAttachment.create as jest.Mock).mockRejectedValue(
      Object.assign(new Error('Unique constraint failed on the fields: (`fileAssetId`)'), { code: 'P2002' }),
    );
    await expect(svc.add('ann-1', 'fa-1', '', 'u-1')).rejects.toMatchObject({
      status: 400,
      response: { code: 'ATTACHMENT_ASSET_NOT_ADOPTABLE' },
    });
  });
});

describe('AddAnnouncementAttachmentDto（审计第 5 处：请求体从内联类型改为 DTO）', () => {
  const errorsOf = (body: Record<string, unknown>) => {
    const dto = new AddAnnouncementAttachmentDto();
    Object.assign(dto, body);
    return validateSync(dto, { whitelist: true });
  };

  it('只带 fileAssetId 通过；缺它、或它不是字符串 → 报错', () => {
    expect(errorsOf({ fileAssetId: 'cmabc' })).toHaveLength(0);
    expect(errorsOf({ title: '只有标题' })).not.toHaveLength(0);
    expect(errorsOf({ fileAssetId: 123 })).not.toHaveLength(0);
  });

  it('标题超过 255 字 → 报错', () => {
    expect(errorsOf({ fileAssetId: 'cmabc', title: '标'.repeat(256) })).not.toHaveLength(0);
  });
});

describe('AnnouncementAttachmentService.remove — 只在文件确属这条挂载独占时才删源文件（审计第 5 处）', () => {
  const OWN = { id: 'fa-1', key: 'uploads/2026-11-30/a.pdf', category: 'announcement' };
  const mount = (fileAsset: Record<string, unknown>) => ({ id: 'aa-1', fileAssetId: 'fa-1', fileAsset });
  const removeObject = minioClient.removeObject as jest.Mock;

  beforeEach(() => {
    removeObject.mockReset();
    removeObject.mockResolvedValue(undefined);
  });

  it('本人独占的公告附件：删挂载 → 删对象 → 删文件记录', async () => {
    const { svc, prisma } = buildService();
    prisma.announcementAttachment.findUnique.mockResolvedValue(mount(OWN));
    await expect(svc.remove('aa-1')).resolves.toEqual({ deleted: true });
    expect(prisma.announcementAttachment.delete).toHaveBeenCalledWith({ where: { id: 'aa-1' } });
    expect(removeObject).toHaveBeenCalledWith('test-bucket', OWN.key);
    expect(prisma.fileAsset.delete).toHaveBeenCalledWith({ where: { id: 'fa-1' } });
  });

  it.each([
    ['别的类目（修复前挂进来的证据件）', { id: 'fa-1', key: 'evidence/x.pdf', category: 'bid_evaluation_handover' }, {}],
    ['公告类目，但删掉本挂载后仍被招标文件引用', OWN, { bidDocuments: 1 }],
    ['公告类目，但删掉本挂载后仍有别的公告引用', OWN, { announcementAttachments: 1 }],
  ])('%s → 只解挂：不删对象、不删文件记录', async (_name, fileAsset, refs) => {
    const { svc, prisma } = buildService({ refs });
    prisma.announcementAttachment.findUnique.mockResolvedValue(mount(fileAsset));
    await expect(svc.remove('aa-1')).resolves.toEqual({ deleted: true });
    expect(prisma.announcementAttachment.delete).toHaveBeenCalledWith({ where: { id: 'aa-1' } });
    expect(removeObject).not.toHaveBeenCalled();
    expect(prisma.fileAsset.delete).not.toHaveBeenCalled();
  });

  it('对象删不掉 → 保留文件记录并告警（不留一个查不到的孤儿对象）', async () => {
    const { svc, prisma } = buildService();
    prisma.announcementAttachment.findUnique.mockResolvedValue(mount(OWN));
    removeObject.mockRejectedValueOnce(new Error('对象存储不可用'));
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
    await expect(svc.remove('aa-1')).resolves.toEqual({ deleted: true });
    expect(prisma.fileAsset.delete).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it('对象已删、文件记录删不掉 → 仍返回已删除并告警（挂载行已删，附件对使用者已经不在）', async () => {
    const { svc, prisma } = buildService();
    prisma.announcementAttachment.findUnique.mockResolvedValue(mount(OWN));
    prisma.fileAsset.delete.mockRejectedValueOnce(new Error('数据库不可用'));
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
    await expect(svc.remove('aa-1')).resolves.toEqual({ deleted: true });
    expect(warn).toHaveBeenCalled();
  });

  it('挂载不存在 → 404 NOT_FOUND', async () => {
    const { svc } = buildService();
    await expect(svc.remove('nope')).rejects.toMatchObject({ status: 404, response: { code: 'NOT_FOUND' } });
  });
});

describe('AnnouncementAttachmentService.stream — 按文件头识别（审计第 5 处）', () => {
  const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n');
  const HTML = Buffer.from('<!DOCTYPE html><html><script>alert(1)</script></html>');
  const SVG = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('[Content_Types].xml'), Buffer.from('word/document.xml')]);
  const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const statObject = minioClient.statObject as jest.Mock;
  const getPartialObject = minioClient.getPartialObject as jest.Mock;
  const getObject = minioClient.getObject as jest.Mock;

  const LIVE_ANNOUNCEMENT = { id: 'ann-1', status: 'PUBLISHED', publicityEnd: null, dataClass: null, relatedProjectCode: null, metadata: {} };

  /** 造一条已发布公告上的附件并下载；realSize 是对象存储里对象的真实大小 */
  const serve = async (fileAsset: Record<string, unknown>, content: Buffer, realSize = content.length) => {
    const { svc, prisma } = buildService();
    prisma.announcementAttachment.findUnique.mockResolvedValue({ id: 'aa-1', fileAsset, announcement: LIVE_ANNOUNCEMENT });
    statObject.mockResolvedValue({ size: realSize });
    getPartialObject.mockResolvedValue(Readable.from([content]));
    getObject.mockResolvedValue(Readable.from([content]));
    const res = Object.assign(new PassThrough(), { setHeader: jest.fn() });
    res.resume();
    await svc.stream('aa-1', res, undefined);
    return res;
  };

  beforeEach(() => {
    [statObject, getPartialObject, getObject].forEach((mock) => mock.mockReset());
  });

  it('内容是 PDF → 内联打开；类型取识别结果，长度取对象实际大小而不是行内的 size', async () => {
    const res = await serve({ id: 'fa-1', key: 'uploads/x.pdf', originalName: '附件.pdf', mimeType: 'application/pdf', size: 1 }, PDF);
    expect(getPartialObject).toHaveBeenCalledWith('test-bucket', 'uploads/x.pdf', 0, PDF.length);
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf');
    expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', 'inline; filename="%E9%99%84%E4%BB%B6.pdf"');
    expect(res.setHeader).toHaveBeenCalledWith('Content-Length', String(PDF.length));
    expect(res.setHeader).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
  });

  it('行内自报的类型不可信：声明 octet-stream、内容是 PDF → 照样内联打开', async () => {
    const res = await serve({ id: 'fa-1', key: 'k', originalName: 'a.pdf', mimeType: 'application/octet-stream', size: PDF.length }, PDF);
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf');
    expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', expect.stringMatching(/^inline;/));
  });

  it.each([
    ['自报 text/html 的 HTML', 'text/html', 'evil.pdf', HTML],
    ['自报 image/svg+xml 的 SVG', 'image/svg+xml', 'evil.svg', SVG],
    ['自报 application/pdf 的 HTML', 'application/pdf', 'evil.pdf', HTML],
    ['Word 文档', DOCX_MIME, '文件.docx', DOCX],
  ])('%s → 按附件下载', async (_name, declared, originalName, content) => {
    const res = await serve({ id: 'fa-1', key: 'k', originalName, mimeType: declared, size: content.length }, content);
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/octet-stream');
    expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', `attachment; filename="${encodeURIComponent(originalName)}"`);
    expect(res.setHeader).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
  });

  it('只取文件头 4KB 来识别：大文件不会整个读进内存', async () => {
    await serve({ id: 'fa-1', key: 'k', originalName: '大.pdf', mimeType: 'application/pdf', size: 99 }, PDF, 99 * 1024 * 1024);
    expect(getPartialObject).toHaveBeenCalledWith('test-bucket', 'k', 0, 4096);
  });

  it('空文件：不取文件头，按附件下发、长度 0', async () => {
    const res = await serve({ id: 'fa-1', key: 'k', originalName: '空.pdf', mimeType: 'application/pdf', size: 0 }, PDF, 0);
    expect(getPartialObject).not.toHaveBeenCalled();
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/octet-stream');
    expect(res.setHeader).toHaveBeenCalledWith('Content-Length', '0');
  });

  it('对象已不在存储里 → 404 FILE_MISSING：不写任何响应头、不取对象', async () => {
    const { svc, prisma } = buildService();
    prisma.announcementAttachment.findUnique.mockResolvedValue({
      id: 'aa-1',
      fileAsset: { id: 'fa-1', key: 'gone.pdf', originalName: 'gone.pdf', mimeType: 'application/pdf', size: 5 },
      announcement: LIVE_ANNOUNCEMENT,
    });
    statObject.mockRejectedValue(Object.assign(new Error('The specified key does not exist.'), { code: 'NoSuchKey' }));
    const res = Object.assign(new PassThrough(), { setHeader: jest.fn() });
    await expect(svc.stream('aa-1', res, undefined)).rejects.toMatchObject({ status: 404, response: { code: 'FILE_MISSING' } });
    expect(res.setHeader).not.toHaveBeenCalled();
    expect(getPartialObject).not.toHaveBeenCalled();
    expect(getObject).not.toHaveBeenCalled();
  });

  it('公告已下线：可见性闸门在前，不碰对象存储（既有口径）', async () => {
    const { svc, prisma } = buildService();
    prisma.announcementAttachment.findUnique.mockResolvedValue({
      id: 'aa-1',
      fileAsset: { id: 'fa-1', key: 'k', originalName: 'a.pdf', mimeType: 'application/pdf', size: PDF.length },
      announcement: { ...LIVE_ANNOUNCEMENT, status: 'ARCHIVED' },
    });
    const res = Object.assign(new PassThrough(), { setHeader: jest.fn() });
    await expect(svc.stream('aa-1', res, undefined)).rejects.toMatchObject({ response: { code: 'OFFLINED' } });
    expect(statObject).not.toHaveBeenCalled();
  });
});

describe('AnnouncementAttachmentService.attachFromObject — 类型、大小、键扩展名取自内容（审计第 5 处）', () => {
  const readBufferMock = readAttachmentBuffer as unknown as jest.Mock;
  const HTML = Buffer.from('<!DOCTYPE html><html><script>alert(1)</script></html>');
  const DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('[Content_Types].xml'), Buffer.from('word/document.xml')]);
  const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

  beforeEach(() => {
    readBufferMock.mockReset();
    (minioClient.putObject as jest.Mock).mockReset();
  });

  it('声明 text/html 的网页脚本：存成 octet-stream、键 .bin、大小取实际字节数（入参 size 被忽略）', async () => {
    readBufferMock.mockResolvedValue(HTML);
    const { svc, prisma } = buildService();
    // 多带 mimeType、size 两个已作废的入参：旧客户端还会发它们
    const dto = { objectKey: 'project-management/600-x-evil.pdf', fileName: 'evil.pdf', title: '采购文件', mimeType: 'text/html', size: 1 };

    await svc.attachFromObject('ann-1', dto, 'u-1');

    expect(minioClient.putObject).toHaveBeenCalledWith(
      'test-bucket',
      expect.stringMatching(/^uploads\/\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}\.bin$/),
      HTML,
      HTML.length,
      { 'Content-Type': 'application/octet-stream' },
    );
    expect(prisma.fileAsset.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        mimeType: 'application/octet-stream', size: HTML.length, originalName: 'evil.pdf', category: 'announcement', uploaderId: 'u-1',
      }),
    });
  });

  it('内容是 Word 文档、文件名却叫 .pdf → 按 docx 存（键 .docx）', async () => {
    readBufferMock.mockResolvedValue(DOCX);
    const { svc } = buildService();
    await svc.attachFromObject('ann-1', { objectKey: 'project-management/600-x-采购文件.pdf', fileName: '采购文件.pdf' }, 'u-1');
    expect(minioClient.putObject).toHaveBeenCalledWith(
      'test-bucket', expect.stringMatching(/\.docx$/), DOCX, DOCX.length, { 'Content-Type': DOCX_MIME },
    );
  });

  it('内容是 PDF、声明却是 text/html → 仍按 PDF 存（内容优先）', async () => {
    readBufferMock.mockResolvedValue(Buffer.from('%PDF-1.4\n%%EOF'));
    const { svc } = buildService();
    const dto = { objectKey: 'project-management/600-x-a.pdf', fileName: 'a.pdf', mimeType: 'text/html' };
    await svc.attachFromObject('ann-1', dto, 'u-1');
    expect(minioClient.putObject).toHaveBeenCalledWith(
      'test-bucket', expect.stringMatching(/\.pdf$/), expect.any(Buffer), expect.any(Number), { 'Content-Type': 'application/pdf' },
    );
  });
});
