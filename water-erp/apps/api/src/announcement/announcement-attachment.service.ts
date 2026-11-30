import { Injectable, NotFoundException, BadRequestException, Logger } from '@nestjs/common';
import { resolve } from 'node:path';
import { readAttachmentBuffer } from '../common/attachment-object-store';
import { createHash, randomUUID } from 'node:crypto';
import { PUBLIC_VISIBLE_CLASSES } from '@water-erp/shared';
import { PrismaService } from '../prisma/prisma.service';
import { minioClient, MINIO_BUCKET } from '../upload/minio.client';
import { detectMimeByMagic, extensionForMime } from '../upload/file-content-policy';
import { streamToBuffer } from './bid-document.crypto';
import { ATTACHMENT_ASSET_CATEGORY, hasOtherReferences, isAssetAdoptable } from './attachment-adoption.util';
import type { AssetReferenceCounts } from './attachment-adoption.util';

/** 普通公告附件（公开可下载，无加密/权限/付费）—— 复用既有 FileAsset */
/**
 * I-1（2026-11-23 增量审查）：from-object 引用源白名单——「引用采购文件」唯一合法键空间
 * = PMI 阶段附件轨（project-management/<Date.now>-<prefix>-<sanitize>，前端向导
 * selectedTenderObjectKey 即此轨）。白名单制（非 denylist）：未来新增敏感命名空间默认拒，
 * 新增合法引用源须显式扩此清单过评审。加密/证据类键（v3-staging/sealed-backup/签字包/
 * 回流包/专家留痕等）由此天然全拒——挡「读得到但不该公开」的复制挂公告披露链。
 */
const ALLOWED_SOURCE_PREFIXES = ['project-management/'];
/** 下载时允许在浏览器里直接打开的类型——只认按文件头识别出的结果 */
const PUBLIC_INLINE_MIME_TYPES: ReadonlySet<string> = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const SNIFF_BYTES = 4096;


@Injectable()
export class AnnouncementAttachmentService {
  private readonly logger = new Logger(AnnouncementAttachmentService.name);
  constructor(private prisma: PrismaService) {}

  async list(announcementId: string) {
    return this.prisma.announcementAttachment.findMany({
      where: { announcementId },
      include: { fileAsset: { select: { id: true, originalName: true, size: true, mimeType: true } } },
      orderBy: { createdAt: 'asc' },
    });
  }

  async add(announcementId: string, fileAssetId: string, title: string, operatorId: string) {
    const announcement = await this.prisma.announcement.findUnique({ where: { id: announcementId } });
    if (!announcement) throw new NotFoundException({ error: '公告不存在', code: 'NOT_FOUND' });
    const fileAsset = await this.prisma.fileAsset.findUnique({ where: { id: fileAssetId } });
    if (!fileAsset) throw new NotFoundException({ error: '文件不存在', code: 'FILE_NOT_FOUND' });
    // 挂载收编（2026-11-24 审计第 5 处）：只收本人上传、公告类目、没有任何业务引用的文件记录
    if (!isAssetAdoptable(fileAsset, await this.countReferences(fileAssetId), operatorId)) {
      throw new BadRequestException({
        error: '只能挂载本人上传的公告附件，且不能是已被其它公告或业务引用的文件',
        code: 'ATTACHMENT_ASSET_NOT_ADOPTABLE',
      });
    }
    // 唯一约束（2026-11-30 用户裁定）是「先查后建」的数据库兜底：并发挂同一文件撞 P2002 时给同样的 400，不裸 500
    try {
      return await this.prisma.announcementAttachment.create({
        data: { announcementId, fileAssetId, title: title || fileAsset.originalName },
        include: { fileAsset: { select: { id: true, originalName: true, size: true, mimeType: true } } },
      });
    } catch (e: unknown) {
      if ((e as { code?: string })?.code === 'P2002') {
        throw new BadRequestException({
          error: '只能挂载本人上传的公告附件，且不能是已被其它公告或业务引用的文件',
          code: 'ATTACHMENT_ASSET_NOT_ADOPTABLE',
        });
      }
      throw e;
    }
  }

  /** 文件记录在各业务关系上的引用数——挂载与删除共用这一个口径 */
  private async countReferences(fileAssetId: string): Promise<AssetReferenceCounts> {
    const row = await this.prisma.fileAsset.findUnique({
      where: { id: fileAssetId },
      select: {
        _count: { select: { announcementAttachments: true, bidDocuments: true, chatMessages: true, expertMemos: true } },
        archiveMeta: { select: { id: true } },
      },
    });
    return {
      announcementAttachments: row?._count.announcementAttachments ?? 0,
      bidDocuments: row?._count.bidDocuments ?? 0,
      chatMessages: row?._count.chatMessages ?? 0,
      expertMemos: row?._count.expertMemos ?? 0,
      archiveMeta: row?.archiveMeta ? 1 : 0,
    };
  }

  /**
   * 从已有本地对象挂载公告附件（用于「引用项目采购文件」）。
   * 读取 uploads/<objectKey> 本地文件 → 复制到 MinIO → 建 FileAsset + AnnouncementAttachment。
   */
  async attachFromObject(
    announcementId: string,
    dto: {
      objectKey: string;
      fileName?: string;
      title?: string;
    },
    userId?: string,
  ) {
    const announcement = await this.prisma.announcement.findUnique({ where: { id: announcementId } });
    if (!announcement) {
      throw new NotFoundException({ error: '公告不存在', code: 'NOT_FOUND' });
    }

    // I-1：引用源白名单闸（DTO 正则已挡穿越；此闸挡合法 MinIO 键的越权公开复制）
    if (!ALLOWED_SOURCE_PREFIXES.some(prefix => dto.objectKey.startsWith(prefix))) {
      throw new BadRequestException({
        error: `只能引用项目阶段附件里已有的文件`,
        code: 'FORBIDDEN_SOURCE_KEY',
      });
    }

    // 双轨（终审 I4）：本地 miss 回退 MinIO 副本——公告向导「引用采购文件」在容器重建后不再断供
    const buffer = await readAttachmentBuffer(dto.objectKey);
    if (!buffer) {
      throw new NotFoundException({ error: '源文件不存在', code: 'SOURCE_NOT_FOUND' });
    }
    const sha256 = createHash('sha256').update(buffer).digest('hex');

    const baseName = dto.fileName || dto.objectKey;
    // 类型只认文件头（审计第 5 处）：入参的 mimeType、size 不再参与
    const mimeType = detectMimeByMagic(buffer) ?? 'application/octet-stream';
    const key = `uploads/${new Date().toISOString().slice(0, 10)}/${randomUUID()}.${extensionForMime(mimeType) ?? 'bin'}`;

    await minioClient.putObject(MINIO_BUCKET, key, buffer, buffer.length, {
      'Content-Type': mimeType,
    });

    const fileAsset = await this.prisma.fileAsset.create({
      data: {
        key,
        originalName: baseName,
        mimeType,
        size: buffer.length,
        sha256,
        category: 'announcement',
        uploaderId: userId,
      },
    });

    return this.prisma.announcementAttachment.create({
      data: {
        announcementId,
        fileAssetId: fileAsset.id,
        title: dto.title || baseName,
      },
      include: { fileAsset: { select: { id: true, originalName: true, size: true, mimeType: true } } },
    });
  }

  /**
   * 删除挂载（2026-11-24 审计第 5 处）：只有这条挂载独占的公告附件才删对象存储里的对象与文件记录。
   * 别的类目（修复前挂进来的证据件），或删掉本挂载后仍被招标文件、别的公告、聊天、专家备忘、
   * 归档元数据引用的——只解挂。此前无条件删对象再删记录，等于绕过上传端点的删除保护销毁证据件。
   * 三步都不放进数据库事务（对象存储不在事务里）；对象删不掉就保留文件记录，不留查不到的孤儿对象。
   */
  async remove(attachmentId: string) {
    const att = await this.prisma.announcementAttachment.findUnique({ where: { id: attachmentId }, include: { fileAsset: true } });
    if (!att) throw new NotFoundException({ error: '附件不存在', code: 'NOT_FOUND' });
    await this.prisma.announcementAttachment.delete({ where: { id: attachmentId } });
    const asset = att.fileAsset;
    // 没有文件记录、类目不是公告附件、或本挂载之外还有引用：到此为止，只解挂
    if (!asset || asset.category !== ATTACHMENT_ASSET_CATEGORY) return { deleted: true };
    if (hasOtherReferences(await this.countReferences(asset.id))) return { deleted: true };
    // 这条挂载独占该文件：先删对象，成功了再删文件记录
    try {
      await minioClient.removeObject(MINIO_BUCKET, asset.key);
    } catch (e) {
      this.logger.warn(`MinIO 对象删除失败，保留文件记录 ${asset.key}: ${(e as Error).message}`);
      return { deleted: true };
    }
    await this.prisma.fileAsset.delete({ where: { id: asset.id } }).catch((e: unknown) => {
      this.logger.warn(`附件对象已删，文件记录删除失败 ${asset.key}: ${(e as Error).message}`);
    });
    return { deleted: true };
  }

  /**
   * 附件下载闸门（2026-10-28）：与 getPublic 同口径——公开公告匿名可下；RESTRICTED 定向
   * 公告仅白名单供应商（登录 token → Supplier.userId 反查 → restrictedSupplierIds 命中）；
   * 已下线（公示期满 PUBLISHED / ARCHIVED）与未发布一律拒绝（2026-10-20 裁定「正文不可看
   * 则附件亦不可下载」此前只在列表/详情剥除层生效，凭附件 ID 直链可绕行——三端加入口后
   * 该绕行面变真，收口于此）。
   */
  private async assertDownloadable(ann: any, user?: { sub?: string; role?: string }) {
    // A2（表 B.1）：应保密/未公开级的公告，附件同为不可公开
    if (ann.dataClass && !(PUBLIC_VISIBLE_CLASSES as readonly string[]).includes(ann.dataClass)) {
      throw new BadRequestException({ error: '公告不存在或不可公开', code: 'NOT_PUBLIC' });
    }
    // P1 收口（同 getPublic）+「受邀即授权」（2026-10-21 既有裁定口径，对齐采购文件
    // checkEligibility）：RESTRICTED 定向公告附件放行集 = 被选定供应商（restrictedSupplierIds
    // 命中）∪ 公告关联项目的受邀供应商（BidSupplier）。邀请步骤后补的供应商只写 BidSupplier、
    // 不回写公告白名单——不得出现「项目机会正文可见、采购文件可下、附件却 400」的口径分叉。
    const meta = (ann.metadata ?? {}) as Record<string, unknown>;
    if (meta.visibility === 'RESTRICTED') {
      let eligible = false;
      if (user?.sub) {
        const supplier = await this.prisma.supplier.findUnique({
          where: { userId: user.sub },
          select: { id: true },
        });
        eligible =
          !!supplier &&
          Array.isArray(meta.restrictedSupplierIds) &&
          (meta.restrictedSupplierIds as string[]).includes(supplier.id);
        if (!eligible && supplier) {
          const codes = [ann.relatedProjectCode, typeof meta.projectCode === 'string' ? meta.projectCode : null]
            .filter((c): c is string => !!c);
          const project = codes.length > 0
            ? await this.prisma.bidProject.findFirst({ where: { projectCode: { in: codes } }, select: { id: true } })
            : null;
          if (project) {
            eligible = !!(await this.prisma.bidSupplier.findFirst({
              where: { projectId: project.id, supplierId: supplier.id },
              select: { id: true },
            }));
          }
        }
      }
      if (!eligible) {
        throw new BadRequestException({ error: '公告不存在或不可公开', code: 'NOT_PUBLIC' });
      }
    }
    if (ann.status === 'ARCHIVED') {
      throw new BadRequestException({ error: '该公告已下线，附件不再提供下载', code: 'OFFLINED' });
    }
    if (ann.status !== 'PUBLISHED') {
      throw new BadRequestException({ error: '公告未发布，附件不可下载', code: 'NOT_PUBLISHED' });
    }
    if (ann.publicityEnd && new Date(ann.publicityEnd).getTime() < Date.now()) {
      throw new BadRequestException({ error: '该公告公示期已过，附件不再提供下载', code: 'PUBLICITY_ENDED' });
    }
  }

  /** 公开下载附件（流式；匿名可下公开公告附件，可见性闸门与公告详情同口径） */
  async stream(attachmentId: string, res: any, user?: { sub?: string; role?: string }) {
    const att = await this.prisma.announcementAttachment.findUnique({
      where: { id: attachmentId },
      include: {
        fileAsset: true,
        announcement: { select: { id: true, status: true, publicityEnd: true, dataClass: true, relatedProjectCode: true, metadata: true } },
      },
    });
    if (!att) throw new NotFoundException({ error: '附件不存在', code: 'NOT_FOUND' });
    await this.assertDownloadable(att.announcement, user);
    const fa = att.fileAsset;
    // 长度取对象实际大小：存量行的 size 曾取自请求，与对象不符会让下载被截断或挂起
    const stat = await minioClient.statObject(MINIO_BUCKET, fa.key).catch((e: { code?: string }) => {
      if (e?.code === 'NoSuchKey' || e?.code === 'NotFound') {
        throw new NotFoundException({ error: '附件文件不存在', code: 'FILE_MISSING' });
      }
      throw e;
    });
    const size = Number(stat.size ?? 0);
    const head = size > 0
      ? await streamToBuffer(await minioClient.getPartialObject(MINIO_BUCKET, fa.key, 0, Math.min(SNIFF_BYTES, size)))
      : Buffer.alloc(0);
    // 类型只认文件头：行内的 mimeType 是上传时的自报，存量行可能把网页脚本存成了「PDF」
    const detected = detectMimeByMagic(head);
    const inlineType = detected && PUBLIC_INLINE_MIME_TYPES.has(detected) ? detected : null;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', inlineType ?? 'application/octet-stream');
    res.setHeader('Content-Length', String(size));
    res.setHeader('Content-Disposition', `${inlineType ? 'inline' : 'attachment'}; filename="${encodeURIComponent(fa.originalName)}"`);
    const stream = await minioClient.getObject(MINIO_BUCKET, fa.key);
    stream.pipe(res);
    return stream;
  }
}
