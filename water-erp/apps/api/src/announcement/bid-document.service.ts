import { Injectable, BadRequestException, NotFoundException, ForbiddenException, ConflictException, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { minioClient, MINIO_BUCKET } from '../upload/minio.client';
import { assertPmiAttachmentSourceKey } from '../common/attachment-key.util';
import { readAttachmentBuffer } from '../common/attachment-object-store';
import { encryptBuffer, decryptBuffer, streamToBuffer } from './bid-document.crypto';
import { wrapKey, unwrapKey, isWrappedKey } from '../common/crypto/envelope-crypto';
import { convertOfficeToPdf } from '../common/office-to-pdf.util';
import { normalizeMultipartFilename } from '../common/filename-encoding.util';
import * as crypto from 'crypto';

export type AccessScope = 'OPEN' | 'INVITED';

@Injectable()
export class BidDocumentService {
  private readonly logger = new Logger(BidDocumentService.name);

  constructor(private prisma: PrismaService) {}

  /* ── 管理端：上传加密招标文件 ── */
  async upload(
    announcementId: string,
    file: Express.Multer.File,
    config: {
      title?: string;
      accessScope?: AccessScope;
      requirePayment?: boolean;
      price?: number;
      bidProjectId?: string;
      allowedSupplierIds?: string[];
      downloadMode?: 'free' | 'encrypted';
      downloadPassword?: string;
    },
    uploaderId: string,
  ) {
    const announcement = await this.prisma.announcement.findUnique({ where: { id: announcementId } });
    if (!announcement) throw new NotFoundException({ error: '公告不存在', code: 'NOT_FOUND' });
    // 补遗公告可引用采购文件（2026-11-06 用户裁定）：与采购公告同链——加密上传 + 免费/解密下载方式
    if (announcement.type !== 'BID_NOTICE' && announcement.type !== 'ADDENDUM') {
      throw new BadRequestException({ error: '仅采购公告/补遗公告可上传采购文件', code: 'NOT_BID_NOTICE' });
    }
    const existing = await this.prisma.bidDocument.findUnique({ where: { announcementId } });
    if (existing) throw new BadRequestException({ error: '该公告已有采购文件，请先删除', code: 'DOC_EXISTS' });
    this.assertDownloadModeConfig(config);

    // ① multipart 文件名 latin1 误读归一化（条件式安全版，2026-11-13）+ ② docx/doc 转 PDF（标书获取页可预览）
    const originalName = normalizeMultipartFilename(file.originalname);
    let buffer = file.buffer;
    let mimeType = file.mimetype;
    let displayName = originalName;
    const converted = await convertOfficeToPdf(file.buffer, file.mimetype, originalName);
    if (converted) {
      buffer = converted.buffer;
      mimeType = converted.mimeType;
      displayName = converted.fileName;
    }

    // 加密（转换后的 buffer，若转了 pdf 则加密 pdf 内容）
    const { ciphertext, decryptKey } = encryptBuffer(buffer);

    // 存 MinIO（密文）+ FileAsset 元数据
    const date = new Date().toISOString().slice(0, 10);
    const key = `bid-doc/${date}/${crypto.randomBytes(8).toString('hex')}.enc`;
    await minioClient.putObject(MINIO_BUCKET, key, ciphertext, ciphertext.length, { 'Content-Type': 'application/octet-stream' });
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex'); // 原文 sha256，便于校验
    const asset = await this.prisma.fileAsset.create({
      data: { key, originalName: displayName, mimeType, size: buffer.length, sha256, category: 'bid_document', uploaderId },
    });

    const accessScope = config.accessScope || 'OPEN';
    const doc = await this.prisma.bidDocument.create({
      data: {
        announcementId,
        fileAssetId: asset.id,
        title: config.title || displayName,
        accessScope,
        requirePayment: config.requirePayment ?? false,
        price: config.requirePayment ? config.price : null,
        decryptKey: wrapKey(decryptKey, process.env.KMS_SECRET!),
        bidProjectId: accessScope === 'INVITED' ? config.bidProjectId : null,
      },
    });
    await this.backfillProjectLink(doc, announcement);

    // INVITED 白名单 → 建 eligible access 记录
    if (accessScope === 'INVITED' && config.allowedSupplierIds?.length) {
      await this.syncWhitelist(doc.id, config.allowedSupplierIds);
    }
    // 解密下载：密码写入公告 metadata（供应商端下载时校验，见 downloadForSupplier）。
    // 免费（或不传）时清残留——防「删旧加密文件→免费重传」静默继承旧密码
    if (config.downloadMode === 'encrypted') {
      await this.writeDownloadPassword(announcementId, config.downloadPassword);
    } else {
      await this.clearDownloadPassword(announcementId);
    }
    return this.getForManagement(announcementId);
  }

  /* ── 管理端：从已有 MinIO 对象创建加密招标文件（公告发布「引用采购文件」链路）──
   *  P1b（2026-08-17）：发布向导勾选「引用采购文件」后原仅挂普通附件，BidDocument 断链，
   *  导致供应商端下载、AI 提取得分点（TENDER_NOT_READY）全挂。此处与 upload 共用
   *  「docx→PDF 转换 + 加密 + MinIO + FileAsset + BidDocument」链路。 */
  async attachFromObject(
    announcementId: string,
    input: {
      objectKey: string;
      fileName?: string;
      mimeType?: string;
      title?: string;
      bidProjectId?: string;
      uploaderId?: string | null;
    },
  ) {
    const announcement = await this.prisma.announcement.findUnique({ where: { id: announcementId } });
    if (!announcement) throw new NotFoundException({ error: '公告不存在', code: 'NOT_FOUND' });
    // 变更公告可建采购文件（2026-11-20 变更采购文件）：新文件挂变更公告，旧采购公告
    // 文件由发布联动置 superseded（见 announcement.service syncChangeDocument）
    if (announcement.type !== 'BID_NOTICE' && announcement.type !== 'CHANGE_NOTICE') {
      throw new BadRequestException({ error: '仅采购公告与变更公告可创建采购文件', code: 'NOT_BID_NOTICE' });
    }
    const existing = await this.prisma.bidDocument.findUnique({ where: { announcementId } });
    if (existing) {
      this.logger.log(`公告 ${announcementId} 已有招标文件，跳过 attachFromObject`);
      return this.getForManagement(announcementId);
    }

    // ① 源键闸（审计 P1-2 后半，2026-11-24）：源键来自公告 metadata.selectedTenderObjectKey（客户端可写），
    //    只认 PMI 阶段附件键；读取统一走带越界拦截的 readAttachmentBuffer（本地主轨优先，miss 回退 MinIO 副本）。
    //    旧实现按任意键直读对象存储、失败再裸读本地路径——指向 .env 一类文件会被加密成「公开范围」的招标文件。
    assertPmiAttachmentSourceKey(input.objectKey);
    const sourceBuffer = await readAttachmentBuffer(input.objectKey);
    if (!sourceBuffer) {
      throw new BadRequestException({ error: '采购文件对象不存在（本地与对象存储均未找到）', code: 'SOURCE_NOT_FOUND' });
    }
    if (sourceBuffer.length === 0) {
      throw new BadRequestException({ error: '采购文件对象为空', code: 'EMPTY_SOURCE' });
    }

    // ② 文件名/类型兜底 + docx/doc 转 PDF（与 upload 一致）
    // 注意：本路径不经 multer（latin1 误读只出现在 multipart 上传），input.fileName 来自公告
    // metadata，已是正确 UTF-8。objectKey 段是服务端合成的 ASCII key，过条件式
    // normalizeMultipartFilename 对纯 ASCII 恒等、对意外混入的高位字节安全兜底（2026-11-13）。
    const originalName = input.fileName || normalizeMultipartFilename(input.objectKey.split('/').pop() || '采购文件');
    let buffer = sourceBuffer;
    let mimeType = input.mimeType || 'application/octet-stream';
    let displayName = originalName;
    const converted = await convertOfficeToPdf(sourceBuffer, mimeType, originalName);
    if (converted) {
      buffer = converted.buffer;
      mimeType = converted.mimeType;
      displayName = converted.fileName;
    }

    // ③ 加密 + 存 MinIO + FileAsset + BidDocument（与 upload 相同）
    const { ciphertext, decryptKey } = encryptBuffer(buffer);
    const date = new Date().toISOString().slice(0, 10);
    const key = `bid-doc/${date}/${crypto.randomBytes(8).toString('hex')}.enc`;
    await minioClient.putObject(MINIO_BUCKET, key, ciphertext, ciphertext.length, { 'Content-Type': 'application/octet-stream' });
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const asset = await this.prisma.fileAsset.create({
      data: {
        key,
        originalName: displayName,
        mimeType,
        size: buffer.length,
        sha256,
        category: 'bid_document',
        uploaderId: input.uploaderId ?? null,
      },
    });
    const doc = await this.prisma.bidDocument.create({
      data: {
        announcementId,
        fileAssetId: asset.id,
        title: input.title || displayName,
        accessScope: 'OPEN',
        requirePayment: false,
        price: null,
        decryptKey: wrapKey(decryptKey, process.env.KMS_SECRET!),
        bidProjectId: input.bidProjectId ?? null,
      },
    });
    // 采购公告发布链（attachFromObject → syncBidProject）会回填；变更公告换源等不经
    // syncBidProject 的路径此前恒 null——统一在此 best-effort 回填（幂等：已有值不动）
    await this.backfillProjectLink(doc, announcement);
    this.logger.log(
      `公告 ${announcementId} 已从对象 ${input.objectKey} 创建加密招标文件（${displayName}）`,
    );
    return this.getForManagement(announcementId);
  }

  /** 文件行项目关联回填（2026-12-18 拟参与稳健口径）：OPEN 文件行 bidProjectId 为 null 时按公告
   *  relatedProjectCode 解析项目回填——编辑面「删除后重新上传」此前建出的行恒 null，供应商端
   *  拟参与按钮（按项目查 OPEN 文件行）随之断链。best-effort：解析不到/失败仅告警，不影响上传。 */
  private async backfillProjectLink(
    doc: { id: string; bidProjectId: string | null },
    announcement: { relatedProjectCode: string | null },
  ): Promise<void> {
    if (doc.bidProjectId) return;
    try {
      const linkedProjectId = await this.resolveProjectIdForAnnouncement(announcement);
      if (linkedProjectId) {
        await this.prisma.bidDocument.update({ where: { id: doc.id }, data: { bidProjectId: linkedProjectId } });
        doc.bidProjectId = linkedProjectId;
        this.logger.log(`公告采购文件 ${doc.id} 已回填项目关联 ${linkedProjectId}`);
      }
    } catch (e) {
      this.logger.warn(`采购文件 ${doc.id} 项目关联回填失败（不阻断）: ${(e as Error).message}`);
    }
  }

  /** 按公告 relatedProjectCode 解析投标项目（announcement.service syncBidProject 同口径的简化版）：
   *  业务编号命中 PMI → 当前轮次项目（PMI 命中时不回退旧轮，同轮次收口）；miss 再按
   *  BidProject 编号直找（直建项目公告回写 BidProject 编码）。 */
  private async resolveProjectIdForAnnouncement(announcement: { relatedProjectCode: string | null }): Promise<string | null> {
    const code = announcement.relatedProjectCode;
    if (!code) return null;
    const pmi = await this.prisma.projectManagementItem.findUnique({
      where: { projectCode: code },
      select: { id: true, currentRound: true },
    });
    if (pmi) {
      const proj = await this.prisma.bidProject.findFirst({
        where: { projectManagementItemId: pmi.id, round: pmi.currentRound ?? 1 },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      });
      return proj?.id ?? null;
    }
    const direct = await this.prisma.bidProject.findUnique({ where: { projectCode: code }, select: { id: true } });
    return direct?.id ?? null;
  }

  /* ── 管理端：更新访问配置 ── */
  async updateConfig(announcementId: string, config: {
    accessScope?: AccessScope;
    requirePayment?: boolean;
    price?: number;
    bidProjectId?: string;
    title?: string;
    allowedSupplierIds?: string[];
    downloadMode?: 'free' | 'encrypted';
    downloadPassword?: string;
  }) {
    const doc = await this.prisma.bidDocument.findUnique({ where: { announcementId } });
    if (!doc) throw new NotFoundException({ error: '采购文件不存在', code: 'NOT_FOUND' });
    this.assertDownloadModeConfig(config);

    const data: any = {};
    if (config.title !== undefined) data.title = config.title;
    if (config.accessScope !== undefined) {
      data.accessScope = config.accessScope;
      if (config.accessScope === 'INVITED') data.bidProjectId = config.bidProjectId ?? doc.bidProjectId;
      if (config.accessScope !== 'INVITED') {
        // 离开 INVITED 时清空白名单 eligible
        await this.prisma.bidDocumentAccess.updateMany({ where: { documentId: doc.id, eligible: true, paid: false }, data: { eligible: false } });
      }
    }
    if (config.requirePayment !== undefined) {
      data.requirePayment = config.requirePayment;
      if (!config.requirePayment) data.price = null;
    }
    if (config.price !== undefined && (config.requirePayment ?? doc.requirePayment)) data.price = config.price;

    await this.prisma.bidDocument.update({ where: { id: doc.id }, data });

    // 下载方式（2026-11-05）：encrypted 写密码 / free 清密码；不传（undefined）不动——
    // 向导 attachFromObject 与旧客户端只改 scope/白名单时不误清密码。
    if (config.downloadMode === 'encrypted') {
      await this.writeDownloadPassword(announcementId, config.downloadPassword);
    } else if (config.downloadMode === 'free') {
      await this.clearDownloadPassword(announcementId);
    }

    if (config.accessScope === 'INVITED' && config.allowedSupplierIds !== undefined) {
      await this.syncWhitelist(doc.id, config.allowedSupplierIds);
    }
    return this.getForManagement(announcementId);
  }

  /**
   * 下载方式入参校验（2026-11-05 用户裁定）：
   * - 付费下载暂不支持——requirePayment=true 新开一律 400（库存 8 条全为免费，零存量兼容负担；
   *   既有付费闭环端点保留，仅不再允许新开）
   * - encrypted 必须携带密码（4-16 位）
   */
  private assertDownloadModeConfig(config: { requirePayment?: boolean; downloadMode?: 'free' | 'encrypted'; downloadPassword?: string }) {
    if (config.requirePayment === true) {
      throw new BadRequestException({ error: '付费下载暂不支持，请选择免费或解密下载', code: 'PAID_NOT_SUPPORTED' });
    }
    if (config.downloadMode === 'encrypted' && (!config.downloadPassword || !/^\S{4,16}$/.test(config.downloadPassword))) {
      throw new BadRequestException({ error: '解密下载必须设置 4-16 位下载密码', code: 'PASSWORD_REQUIRED' });
    }
  }

  /** 密码写公告 metadata（read-modify-write 合并——metadata 是各类型共用的 Json 列，勿整列覆盖） */
  private async writeDownloadPassword(announcementId: string, password?: string) {
    const ann = await this.prisma.announcement.findUnique({ where: { id: announcementId }, select: { metadata: true } });
    const meta: Record<string, any> = { ...((ann?.metadata as Record<string, any>) ?? {}) };
    meta.downloadPassword = password;
    await this.prisma.announcement.update({ where: { id: announcementId }, data: { metadata: meta } });
  }

  /** 免费下载：清除密码（同样合并写，保留 metadata 其余键） */
  private async clearDownloadPassword(announcementId: string) {
    const ann = await this.prisma.announcement.findUnique({ where: { id: announcementId }, select: { metadata: true } });
    const meta: Record<string, any> = { ...((ann?.metadata as Record<string, any>) ?? {}) };
    if (!('downloadPassword' in meta)) return;
    delete meta.downloadPassword;
    await this.prisma.announcement.update({ where: { id: announcementId }, data: { metadata: meta } });
  }

  /** 同步白名单：以传入列表为准，重建 eligible 记录（保留已付款） */
  private async syncWhitelist(documentId: string, allowedSupplierIds: string[]) {
    const existing = await this.prisma.bidDocumentAccess.findMany({ where: { documentId } });
    const allowed = new Set(allowedSupplierIds);
    for (const a of existing) {
      if (!allowed.has(a.supplierId) && !a.paid) {
        await this.prisma.bidDocumentAccess.update({ where: { id: a.id }, data: { eligible: false } });
      }
    }
    for (const supplierId of allowedSupplierIds) {
      await this.prisma.bidDocumentAccess.upsert({
        where: { documentId_supplierId: { documentId, supplierId } },
        update: { eligible: true },
        create: { documentId, supplierId, eligible: true },
      });
    }
  }

  /* ── 管理端：删除招标文件 ── */
  async remove(announcementId: string) {
    const doc = await this.prisma.bidDocument.findUnique({ where: { announcementId } });
    if (!doc) throw new NotFoundException({ error: '采购文件不存在', code: 'NOT_FOUND' });
    const asset = await this.prisma.fileAsset.findUnique({ where: { id: doc.fileAssetId } });
    await this.prisma.bidDocument.delete({ where: { id: doc.id } });
    if (asset) {
      try { await minioClient.removeObject(MINIO_BUCKET, asset.key); } catch (e) { this.logger.warn(`remove minio object failed: ${(e as Error).message}`); }
      await this.prisma.fileAsset.delete({ where: { id: asset.id } }).catch(() => {});
    }
    // 删除即重置下载方式：清残留密码——防重新上传（免费）后供应商仍被要求输入已删文件的旧密码
    await this.clearDownloadPassword(announcementId);
    return { deleted: true };
  }

  /* ── 管理端：查看招标文件 + 访问/到账列表 ── */
  async getForManagement(announcementId: string) {
    const doc = await this.prisma.bidDocument.findUnique({
      where: { announcementId },
      include: { fileAsset: { select: { id: true, originalName: true, size: true, mimeType: true } }, announcement: { select: { metadata: true } }, accesses: { include: { supplier: { select: { id: true, name: true } } }, orderBy: { createdAt: 'desc' } } },
    });
    if (!doc) return null;
    const annMeta = (doc.announcement as any)?.metadata as Record<string, any> | undefined;
    return {
      id: doc.id,
      announcementId: doc.announcementId,
      title: doc.title,
      accessScope: doc.accessScope,
      requirePayment: doc.requirePayment,
      price: doc.price !== null ? Number(doc.price) : null,
      bidProjectId: doc.bidProjectId,
      downloadCount: doc.downloadCount,
      // 下载方式回显（2026-11-05）：管理端可见密码本身——需线下告知供应商；
      // 供应商端 getForSupplier 只回 needPassword 布尔，密码不下发。
      downloadMode: annMeta?.downloadPassword ? 'encrypted' : 'free',
      downloadPassword: annMeta?.downloadPassword ?? null,
      fileName: doc.fileAsset.originalName,
      fileSize: doc.fileAsset.size,
      allowedSupplierIds: doc.accesses.filter(a => a.eligible).map(a => a.supplierId),
      accesses: doc.accesses.map(a => ({
        supplierId: a.supplierId,
        supplierName: a.supplier.name,
        eligible: a.eligible,
        paid: a.paid,
        paidAt: a.paidAt,
        paymentRef: a.paymentRef,
        downloadCount: a.downloadCount,
        lastDownloadAt: a.lastDownloadAt,
      })),
    };
  }

  /* ── 管理端：确认到账 ── */
  async confirmPayment(announcementId: string, supplierId: string, paymentRef?: string) {
    const doc = await this.prisma.bidDocument.findUnique({ where: { announcementId } });
    if (!doc) throw new NotFoundException({ error: '采购文件不存在', code: 'NOT_FOUND' });
    const access = await this.prisma.bidDocumentAccess.upsert({
      where: { documentId_supplierId: { documentId: doc.id, supplierId } },
      update: { paid: true, paidAt: new Date(), paymentRef, eligible: true },
      create: { documentId: doc.id, supplierId, eligible: true, paid: true, paidAt: new Date(), paymentRef },
    });
    return { success: true, access };
  }

  /* ── 供应商端：查看某招标公示的招标文件（含自身权限/付费状态）── */
  async getForSupplier(announcementId: string, supplierId: string) {
    const doc = await this.prisma.bidDocument.findUnique({
      where: { announcementId },
      include: { announcement: { select: { id: true, title: true, type: true, status: true, metadata: true } } },
    });
    // 补遗公告引用的采购文件同链可取（2026-11-06）：公告中心补遗详情的下载卡走此端点；
    // 变更公告的采购文件同链（2026-11-20 变更采购文件）
    if (!doc || !['BID_NOTICE', 'ADDENDUM', 'CHANGE_NOTICE'].includes(doc.announcement.type)) return null;

    // 旧文件已被变更公告替换（2026-11-20）：不可下载，提示去变更公告下载新文件。
    // 加固：指向的变更公告已不存在（硬删/级联）→ 视为未替换放行旧文件——避免旧文件
    // 永久锁死且无新文件可下（变更公告本体删除时其 BidDocument 已级联消失）
    let supersededBy: { announcementId: string; title: string } | null = null;
    if (doc.supersededByAnnouncementId) {
      const ann = await this.prisma.announcement.findUnique({
        where: { id: doc.supersededByAnnouncementId },
        select: { id: true, title: true },
      });
      supersededBy = ann ? { announcementId: ann.id, title: ann.title } : null;
    }

    const eligibility = await this.checkEligibility(doc, supplierId);
    const access = await this.prisma.bidDocumentAccess.findUnique({
      where: { documentId_supplierId: { documentId: doc.id, supplierId } },
    });

    // 解密下载模式：需要供应商输入密码才能解密（密码存于 announcement.metadata.downloadPassword）。
    // 2026-11-05 改为模式驱动（配置了密码即生效）——原 DESIGNATED 条件是历史死口径
    //（AccessScope 联合类型早已只剩 OPEN|INVITED），密文模式与可见范围正交。
    const annMeta = (doc.announcement as any)?.metadata as Record<string, any> | undefined;
    const needPassword = !!annMeta?.downloadPassword;

    return {
      id: doc.id,
      announcementId: doc.announcementId,
      title: doc.title,
      accessScope: doc.accessScope,
      requirePayment: doc.requirePayment,
      price: doc.price !== null ? Number(doc.price) : null,
      fileSize: doc.fileAssetId ? (await this.prisma.fileAsset.findUnique({ where: { id: doc.fileAssetId }, select: { size: true } }))?.size : null,
      // 供应商可见的权限结论（不暴露内部白名单）
      eligible: eligibility.eligible,
      reason: supersededBy ? '本采购文件已变更，请前往变更公告下载新文件' : eligibility.reason,
      paid: access?.paid ?? false,
      canDownload: !supersededBy && eligibility.eligible && (!doc.requirePayment || access?.paid === true) && !needPassword,
      needPassword,
      needPayment: doc.requirePayment && !access?.paid,
      downloadCount: access?.downloadCount ?? 0,
      /** 被变更公告替换时的指引（2026-11-20）：前端据此提示「去 xx 变更公告中下载」 */
      supersededBy,
    };
  }

  /** 校验供应商是否有资格（不含付费） */
  private async checkEligibility(doc: any, supplierId: string): Promise<{ eligible: boolean; reason: string }> {
    if (doc.accessScope === 'OPEN') {
      // 公司隔离收紧（2026-10-21 边界闭环）：OPEN=「本公司库」可下载——公告归属公司须 ∈ 供应商
      // APPROVED 归属集；平台级公告（无归属）仍全员；存量跨公司受邀行（BidSupplier）放行（受邀即授权）。
      const ann = await this.prisma.announcement.findUnique({ where: { id: doc.announcementId }, select: { companyId: true } });
      if (!ann?.companyId) return { eligible: true, reason: '公开下载' };
      const links = await this.prisma.supplierCompanyLink.findMany({
        where: { supplierId, companyId: ann.companyId, status: 'APPROVED' },
        select: { companyId: true },
      });
      if (links.length > 0) return { eligible: true, reason: '公开下载' };
      if (doc.bidProjectId) {
        const invited = await this.prisma.bidSupplier.findFirst({ where: { projectId: doc.bidProjectId, supplierId } });
        if (invited) return { eligible: true, reason: '受邀参与本项目' };
      }
      return { eligible: false, reason: '该项目不属于贵司归属公司范围' };
    }
    if (doc.accessScope === 'INVITED') {
      // 检查是否在白名单中（管理员手动指定）
      const whitelist = await this.prisma.bidDocumentAccess.findUnique({ where: { documentId_supplierId: { documentId: doc.id, supplierId } } });
      if (whitelist?.eligible) return { eligible: true, reason: '已列入受邀名单' };
      // 检查是否被邀参与关联项目
      if (doc.bidProjectId) {
        const invited = await this.prisma.bidSupplier.findFirst({ where: { projectId: doc.bidProjectId, supplierId } });
        if (invited) return { eligible: true, reason: '受邀参与本项目' };
      }
      return { eligible: false, reason: '未列入受邀名单且未受邀参与本项目' };
    }
    return { eligible: false, reason: '未知访问模式' };
  }

  /* ── 供应商端：发起付费（生成待付款记录）── */
  async initiatePayment(announcementId: string, supplierId: string, paymentRef?: string) {
    const doc = await this.prisma.bidDocument.findUnique({ where: { announcementId } });
    if (!doc) throw new NotFoundException({ error: '采购文件不存在', code: 'NOT_FOUND' });
    if (!doc.requirePayment) throw new BadRequestException({ error: '该文件无需付费', code: 'NOT_PAID_DOC' });
    const elig = await this.checkEligibility(doc, supplierId);
    if (!elig.eligible) throw new ForbiddenException({ error: elig.reason, code: 'NOT_ELIGIBLE' });
    const access = await this.prisma.bidDocumentAccess.upsert({
      where: { documentId_supplierId: { documentId: doc.id, supplierId } },
      update: { eligible: true, ...(paymentRef !== undefined && { paymentRef }), paid: false },
      create: { documentId: doc.id, supplierId, eligible: true, paid: false, paymentRef },
    });
    return { success: true, paid: access.paid, paymentRef: access.paymentRef, message: '付款记录已提交，等待确认到账' };
  }

  /* ── 供应商端：鉴权下载（解密 + 流式 + 记录）── */
  async downloadForSupplier(announcementId: string, supplierId: string, password?: string, ip?: string | null): Promise<{ buffer: Buffer; fileName: string; mimeType: string }> {
    const doc = await this.prisma.bidDocument.findUnique({ where: { announcementId }, include: { fileAsset: true, announcement: { select: { metadata: true } } } });
    if (!doc) throw new NotFoundException({ error: '采购文件不存在', code: 'NOT_FOUND' });

    // 旧采购文件已被变更公告替换（2026-11-20 变更采购文件）：禁下载，指引去变更公告。
    // 加固：指向的变更公告已不存在 → 视为未替换放行（与 getForSupplier 同口径）
    if (doc.supersededByAnnouncementId) {
      const ann = await this.prisma.announcement.findUnique({ where: { id: doc.supersededByAnnouncementId }, select: { title: true } });
      if (ann) {
        throw new ConflictException({
          error: `本采购文件已变更，请前往变更公告「${ann.title}」下载新文件`,
          code: 'DOC_SUPERSEDED',
        });
      }
    }

    const elig = await this.checkEligibility(doc, supplierId);
    if (!elig.eligible) throw new ForbiddenException({ error: elig.reason, code: 'NOT_ELIGIBLE' });

    // 解密下载模式：配置了密码即须验证（模式驱动，2026-11-05——DESIGNATED 历史条件已废）
    const annMeta = (doc.announcement as any)?.metadata as Record<string, any> | undefined;
    if (annMeta?.downloadPassword) {
      if (!password || password !== annMeta.downloadPassword) {
        throw new ForbiddenException({ error: '下载密码错误', code: 'WRONG_PASSWORD' });
      }
    }
    if (doc.requirePayment) {
      const access = await this.prisma.bidDocumentAccess.findUnique({ where: { documentId_supplierId: { documentId: doc.id, supplierId } } });
      if (!access?.paid) throw new ForbiddenException({ error: '请先完成付费', code: 'PAYMENT_REQUIRED' });
    }

    // 读取密文 → 解密
    // TODO: 大文件下载应使用 createDecryptStream() 进行流式解密，
    // 将 objStream.pipe(createDecryptStream(rawKey)).pipe(response)，
    // 当前 streamToBuffer + decryptBuffer 全量读入内存，对大文件不够友好。
    const objStream = await minioClient.getObject(MINIO_BUCKET, doc.fileAsset.key);
    const ciphertext = await streamToBuffer(objStream);
    const rawKey = isWrappedKey(doc.decryptKey)
      ? unwrapKey(doc.decryptKey, process.env.KMS_SECRET!)
      : doc.decryptKey;
    const plaintext = decryptBuffer(ciphertext, rawKey);

    // 记录下载
    await this.prisma.$transaction([
      this.prisma.bidDocument.update({ where: { id: doc.id }, data: { downloadCount: { increment: 1 } } }),
      this.prisma.bidDocumentAccess.upsert({
        where: { documentId_supplierId: { documentId: doc.id, supplierId } },
        update: { downloadCount: { increment: 1 }, lastDownloadAt: new Date(), lastDownloadIp: ip ?? null },
        create: { documentId: doc.id, supplierId, eligible: true, downloadCount: 1, lastDownloadAt: new Date(), lastDownloadIp: ip ?? null },
      }),
    ]);

    // 公告轨下载落名册（三门户审查 P1-3，2026-11-19）：澄清提问/澄清文件闸（NOT_DOWNLOADED）
    // 与延时开标通知收件面都读 BidSupplier 名册——此前公告轨下载只写 BidDocumentAccess，
    // 未投递供应商恒 403「仅已获取招标文件的供应商可提问」（法定提问窗形同虚设）。
    // 镜像谈判轨 markNegotiationDownloaded 口径：留痕失败静默，不影响已送出的文件；
    // announce-linked 项目 bidProjectId 可空（未联动建项/已解关联）——无项目不写。
    if (doc.bidProjectId) {
      try {
        const supplier = await this.prisma.supplier.findUnique({ where: { id: supplierId }, select: { name: true } });
        if (supplier) {
          await this.prisma.bidSupplier.upsert({
            where: { projectId_supplierName: { projectId: doc.bidProjectId, supplierName: supplier.name } },
            update: { downloadStatus: '已下载', lastDownloadAt: new Date(), ...(supplierId ? { supplierId } : {}) },
            create: { projectId: doc.bidProjectId, supplierId, supplierName: supplier.name, downloadStatus: '已下载', lastDownloadAt: new Date() },
          });
        }
      } catch {
        // 留痕失败静默（同谈判轨口径——下载本身已成功）
      }
    }

    return { buffer: plaintext, fileName: doc.fileAsset.originalName, mimeType: doc.fileAsset.mimeType };
  }
}
