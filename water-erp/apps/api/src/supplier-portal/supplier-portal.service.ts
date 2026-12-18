import { Injectable, BadRequestException, ForbiddenException, ConflictException, NotFoundException, Optional, Inject, Logger, forwardRef } from '@nestjs/common';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { readAttachmentBuffer } from '../common/attachment-object-store';
import { resolve } from 'node:path';
import { bidDocumentLabel, parseAmountToYuan } from '@water-erp/shared';
import type Redis from 'ioredis';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CaVerificationService } from '../ca/ca-verification.service';
import { verificationFailedMessage } from '../ca/verification-failure-copy';
import { NotificationService } from '../notification/notification.service';
import { encryptPasswordVault } from '../auth/password-vault.util';
import { BidDocumentService } from '../announcement/bid-document.service';
import { BidService } from '../bid/bid.service';
import { CreateContactDto } from '../supplier/dto/create-contact.dto';
import { CreateQualificationDto } from '../supplier/dto/create-qualification.dto';
import { CreateChangeRequestDto } from '../supplier/dto/create-change-request.dto';
import { ConvertToRegularDto } from './dto/convert-to-regular.dto';
import { buildClarificationReplyCanonical, buildClarificationReplyCanonicalV2 } from './clarification-reply.util';
import { buildOpeningConfirmCanonical, buildOpeningConfirmCanonicalV2, computeOpeningRecordHash } from './opening-confirm-signature.util';
import { ClarificationReplyDraftDto, SubmitClarificationReplyDto } from './dto/clarification-reply.dto';
import { isSupplierChangeAllowedField, parseHeadcountChangeValue, supplierChangeFieldLabel } from '../supplier/supplier-change-fields';
import { assertCreditCodeChangeable } from '../supplier/credit-code-change.util';
import { resolveEnvelopeVersion } from './envelope-version.util';
import { assertStagedAssetIntact } from './staged-asset-gate.util';
import { assertBidRoleFilenameAllowed } from '../ca/bid-file-format.util';
import { resolveOpeningAmountUnitMap, submissionAmountUnit } from '../bid/opening-amount-unit.util';
import { decryptBuffer, streamToBuffer } from '../announcement/bid-document.crypto';
import { unwrapKey, isWrappedKey } from '../common/crypto/envelope-crypto';
import { sealField, openField } from '../common/crypto/field-crypto';
import { sealChangeValue, openChangeValue } from '../supplier/change-record-pii';
import { captureChangeOldValue } from '../supplier/change-old-value.util';
import { CONVERT_PAYLOAD_VERSION, validateConvertToRegularPayload, assertConvertDuplicates, assertConvertFilesOwned } from '../supplier/convert-to-regular.util';
import { assertNoPendingChange } from '../supplier/change-request-duplicate.util';
import { assertPerformanceChangeAcceptable, loadExistingPerformances, parsePerformanceChangeRows } from '../supplier/performance-change-rules.util';
import { assertCompanyProfileAcceptable } from '../supplier/company-profile-rule.util';
import { openPii, openPiiForMask, sealPii, blindIndexPii } from '../common/crypto/sm-field-crypto';
import { assertContactPhonesUnique, assertPrimaryContactMatchesAccount } from '../supplier/contact-phone-unique';
import { SupplierQualificationClauseService, validateClauseAcks } from './qualification-clause.service';
import type { ClauseAckInput, ClauseAckSnapshot } from './qualification-clause.service';
import { SignatureService } from '../common/crypto/signature.service';
import { OID_SM2_ECC, parseCertificate } from '../common/crypto/x509/x509-cert';
import { TrustStore } from '../common/crypto/x509/trust-store';
import { ERR_PUBLIC_KEY_INVALID_SUPPLIER } from '../common/error-codes';
import { DualEnvelopeService } from '../common/crypto/dual-envelope.service';
import { canonicalJson, computeV3FieldsCommit } from '@water-erp/ukey';
import type { DualEnvelope, EnvelopeRole, SealedFields, DualV3Envelope, V3Fields } from '@water-erp/ukey';
import { minioClient, MINIO_BUCKET } from '../upload/minio.client';
import { attachMinioErrorBridge } from '../common/minio-stream-bridge.util';
import { BidBackupService, BackupFileRole, StagedBackup } from '../bid-backup/bid-backup.service';
import { BidGateway } from '../bid/bid.gateway';
import { isPeriodMismatch, isPriceMismatch, resolveExpectedInYuan, resolveDisplayInYuan } from '../bid/opening-compare.util';
import {
  resolveOpeningFieldConfig,
  computeOpeningFieldConfigHash,
  getDynamicOpeningFields,
  sanitizeDraftCustomFields,
  sanitizeRevealedCustomFields,
} from '../bid/opening-field-config.util';
import { assertDecryptCheckInQuorum } from '../bid/decrypt-quorum.util';
import { LlmService } from '../local-ai/llm.service';
import type { TenderRequirements } from '../ai-bid-analysis/types';
import * as crypto from 'crypto';

/** 开标解密上传文件载荷：生产经 diskStorage 落盘走流式，单测与旧调用兼容内存 Buffer */
export type DecryptUploadFile = Buffer | { path: string; size: number; length: number };

const DECRYPT_STREAM_HWM = 1024 * 1024; // 1 MiB 读缓冲：兼顾吞吐与 20 路并发低 RSS（<1GB）
const DECRYPT_ROLLBACK_GUARD_MS = 55_000;

/** 供应商投标提交/草稿共用的可持久化字段 */
type BidSubmissionData = {
  bidPrice?: string;
  deliveryPeriod?: string;
  qualityCommitment?: string;
  technicalFile?: string;
  businessFile?: string;
  coverLetter?: string;
  technicalFileAssetId?: string;
  businessFileAssetId?: string;
  coverLetterAssetId?: string;
  bidBondAssetId?: string;
  fileHash?: string;
  signature?: string;
  // 前端完整/拆分模型字段（BidSubmit.vue）。由 normalizeBidFileAssets 归一到三角色契约。
  fullBidFileAssetId?: string;
  coverLetterFileAssetId?: string;
  splitFiles?: { tech?: any; biz?: any; other?: any };
  // SCCA dual-v3（阶段2）
  operationId?: string;
  signatureFormat?: string;
  signP7?: string;
  baseRevision?: number;
  openingFieldConfigHash?: string;
  // 附加唱标项草稿（2026-12-14）
  customFields?: Record<string, string>;
  // E2EE: 客户端加密密钥（assetId → "keyHex:ivHex:authTagHex"）
  clientDeks?: Record<string, string>;
  // 双信封 v2（dual-v2 新轨）：客户端密封信封（version/certSn/adminCertId/files/sealedFields/fieldsCommit）
  envelope?: DualEnvelope;
};

/**
 * 仅保留供应商可提交的合法字段，杜绝 Mass Assignment。
 * 原先 controller 用内联类型透传 body（无 class-validator DTO，ValidationPipe whitelist 不生效），
 * `...data` 直接铺进 Prisma data，可被注入 supplierId（冒名投递）/ status:'submitted'（绕过加密+验签+阶段门控）/
 * submittedAt / signedAt 等。此处显式枚举白名单，剥离一切越权字段。
 */
function pickBidSubmissionFields(data: BidSubmissionData) {
  return {
    // bidPrice 入库即密封（防采购管理人员在开标解密前从 DB/工作台读到封存报价）。
    // deliveryPeriod 不加密，但下游暴露点统一按 decryptStatus==='SUCCESS' 门控。
    bidPrice: data.bidPrice ? sealField(data.bidPrice, process.env.KMS_SECRET!) : null,
    deliveryPeriod: data.deliveryPeriod,
    qualityCommitment: data.qualityCommitment,
    technicalFile: data.technicalFile,
    businessFile: data.businessFile,
    coverLetter: data.coverLetter,
    technicalFileAssetId: data.technicalFileAssetId,
    businessFileAssetId: data.businessFileAssetId,
    coverLetterAssetId: data.coverLetterAssetId,
    bidBondAssetId: data.bidBondAssetId,
    fileHash: data.fileHash,
    signature: data.signature,
  };
}

/** 历史 dual-v2 角色 → submission 资产列映射（供 decrypt-upload 存量明文存证锚点反查） */
const DUAL_ROLE_FIELDS: ReadonlyArray<readonly [EnvelopeRole, keyof BidSubmissionData]> = [
  ['technical', 'technicalFileAssetId'],
  ['business', 'businessFileAssetId'],
  ['coverLetter', 'coverLetterAssetId'],
  ['bond', 'bidBondAssetId'],
];

/** 历史 dual-v2 角色 → submission 资产列（decrypt-upload 存量明文存证锚点反查，口径同 DUAL_ROLE_FIELDS） */
const DUAL_ROLE_ASSET_KEY = Object.fromEntries(DUAL_ROLE_FIELDS) as Record<EnvelopeRole, keyof BidSubmissionData>;

/**
 * 把前端「完整标书 / 拆分文件」模型归一到后端三角色（technical/business/coverLetter）契约。
 * BidSubmit.vue 发 fullBidFileAssetId（完整模式）或 splitFiles{tech,biz,other:FileEntry[]}（拆分模式）+ coverLetterFileAssetId（投标函）。
 * 后端加密/备份/开标/AI 分析管道仅认 technical/business/coverLetter——此处翻译，管道与 schema 不动。
 * 拆分模式每类取首个文件对齐后端单槽（多文件支持需 schema 扩展为数组/关联表，当前优先杜绝整盘丢失）。
 */
function normalizeBidFileAssets(data: BidSubmissionData) {
  let technicalFileAssetId = data.technicalFileAssetId;
  let businessFileAssetId = data.businessFileAssetId;
  let coverLetterAssetId = data.coverLetterAssetId;
  if (data.coverLetterFileAssetId) coverLetterAssetId = data.coverLetterFileAssetId;
  if (data.fullBidFileAssetId) technicalFileAssetId = data.fullBidFileAssetId; // 完整标书=整本，归 technical
  const split: any = data.splitFiles;
  if (split) {
    const firstId = (v: any): string | undefined => Array.isArray(v) ? (v[0]?.id ?? v[0]) : v?.id;
    if (firstId(split.tech)) technicalFileAssetId = firstId(split.tech);
    if (firstId(split.biz)) businessFileAssetId = firstId(split.biz);
    if (firstId(split.other) && !coverLetterAssetId) coverLetterAssetId = firstId(split.other);
  }
  data.technicalFileAssetId = technicalFileAssetId;
  data.businessFileAssetId = businessFileAssetId;
  data.coverLetterAssetId = coverLetterAssetId;
}

/**
 * 企业名/CN 归一化：去空白、全半角括号、间隔符和公司形态后缀。
 * 用于 CA 证书 DN 的 CN 段与注册企业名的包含比对。
 */
function normalizeCn(s: string): string {
  return (s || '')
    .replace(/[\s（）()·]/g, '')
    .replace(/(有限责任公司|股份有限公司|有限公司|集团)/g, '');
}

/** 提取证书 DN 的 CN 段（到下一个逗号前，属性名大小写不敏感）；无 CN 段返回 null。 */
function extractDnCn(dn: string): string | null {
  const m = /(?:^|,)\s*cn\s*=\s*([^,]*)/i.exec(dn || '');
  return m ? m[1].trim() : null;
}

/** 采购方式三分类（2026-09-04 立制；2026-11-12 流程互换后口径更新）：
 *  - 公告公开型（询比采购 / 竞价采购 / 谈判采购 / 公开招标等，默认）：
 *    无供应商候选，公告发布 → 全体供应商可见、可投递；公告发布前不可见。
 *    （谈判采购 2026-11-12 互换改发公告——原「邀请型」席位让给邀请招标）
 *  - 邀请型（邀请招标 / 直接采购）：仅受邀供应商（BidSupplier / InvitationRsvp）
 *    可见、可投递，不经采购公告（公告创建侧 INVITED_NO_PROCUREMENT_NOTICE 硬闸）。
 *  以下集合 = 邀请域方式——项目机会可见性与投递准入（assertCanSubmitBid）共用，
 *  漏翻转实录：2026-11-13 邀请招标受邀确认后项目机会不可见（91eba6fd6 只翻了流程
 *  与公告闸，未翻本集合）。 */
const INVITATION_SCOPED_METHODS = new Set(['直接采购', '邀请招标']);

/** 取消参与意向的窗口：开标前 24 小时前可取消（2026-12-11 用户裁定，推翻 2026-12-09 口径「确认后 24 小时内」）。
 *  取消截止 = 开标时间 − 24 小时，只看开标时间、与确认时刻无关。 */
export const INTENT_CANCEL_BEFORE_OPENING_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class SupplierPortalService {
  constructor(
    private prisma: PrismaService,
    private bidDocumentService: BidDocumentService,
    private signatureService: SignatureService,
    private bidBackup: BidBackupService,
    private readonly dualEnvelope: DualEnvelopeService,
    @Inject('REDIS_CLIENT') private redis: Redis,
    private llm: LlmService,
    private notificationService: NotificationService,
    private readonly bidService: BidService,
    @Optional() private readonly gateway?: BidGateway,
    @Optional() @Inject(forwardRef(() => NotificationService))
    private readonly notifications?: NotificationService,
    @Optional() private readonly caVerificationService?: CaVerificationService,
    // 2026-12-11 资格条款流转：确认参与意向的勾选硬闸取公告条款集。与条款服务同模块互相注入，
    // 两侧都走 forwardRef；@Optional 只为既有 spec 的位置参数构造让路——缺席时硬闸抛错、意向不落库，不会静默放行
    @Optional() @Inject(forwardRef(() => SupplierQualificationClauseService))
    private readonly qualificationClauseService?: SupplierQualificationClauseService,
  ) {}

  /**
   * 将供应商上传的履约证明挂接到本企业合同节点。
   * 归属校验必须在服务层完成，避免 controller 或其他调用方只校验合同却跨节点更新。
   */
  async attachContractFulfillmentProof(
    userId: string,
    contractId: string,
    fulfillmentId: string,
    proofAssetId: string,
  ) {
    if (!proofAssetId?.trim()) {
      throw new BadRequestException({ error: '缺少证明文件', code: 'BAD_PARAMS' });
    }
    const normalizedAssetId = proofAssetId.trim();

    const supplier = await this.prisma.supplier.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!supplier) {
      throw new BadRequestException({ error: '供应商信息不存在', code: 'SUPPLIER_NOT_FOUND' });
    }

    return this.prisma.$transaction(async (tx) => {
      const contract = await tx.contract.findFirst({
        where: { id: contractId, supplierId: supplier.id },
        select: { id: true, status: true, signedAssetId: true },
      });
      if (!contract) {
        throw new NotFoundException({ error: '合同不存在', code: 'CONTRACT_NOT_FOUND' });
      }
      if (!['signed', 'performing'].includes(contract.status)) {
        throw new ConflictException({ error: '当前合同状态不允许挂接或替换履约证明', code: 'PROOF_ATTACHMENT_LOCKED' });
      }
      if (!contract.signedAssetId) {
        throw new ConflictException({
          error: '合同缺少签署版文件，暂不能提交履约证明',
          code: 'CONTRACT_SIGNED_ASSET_REQUIRED',
        });
      }

      const fulfillment = await tx.contractFulfillment.findFirst({
        where: { id: fulfillmentId, contractId },
        select: { id: true, contractId: true, status: true, proofAssetId: true },
      });
      if (!fulfillment) {
        throw new NotFoundException({ error: '履约节点不存在', code: 'FULFILLMENT_NOT_FOUND' });
      }
      if (fulfillment.status === 'done') {
        throw new ConflictException({ error: '已完成节点的履约证明不可替换', code: 'PROOF_ATTACHMENT_LOCKED' });
      }

      const asset = await tx.fileAsset.findUnique({
        where: { id: normalizedAssetId },
        select: { id: true, uploaderId: true, category: true },
      });
      if (!asset) {
        throw new NotFoundException({ error: '证明文件不存在', code: 'PROOF_ASSET_NOT_FOUND' });
      }
      if (asset.uploaderId !== userId) {
        throw new ForbiddenException({ error: '证明文件不属于当前账号', code: 'PROOF_ASSET_FORBIDDEN' });
      }
      if (asset.category !== 'contract_document') {
        throw new BadRequestException({ error: '文件分类不是合同履约证明', code: 'PROOF_ASSET_CATEGORY_INVALID' });
      }

      // 合同证据允许在同一合同内复用，但不得串挂到另一合同；否则一份证明可被
      // 伪装成多个合同的独立履约证据，采购端的完成/验收门禁也会随之失真。
      const [otherContractRefs, otherFulfillmentRefs] = await Promise.all([
        tx.contract.findMany({
          where: {
            id: { not: contractId },
            OR: [{ draftAssetId: asset.id }, { signedAssetId: asset.id }],
          },
          select: { id: true },
          take: 1,
        }),
        tx.contractFulfillment.findMany({
          where: { proofAssetId: asset.id, contractId: { not: contractId } },
          select: { id: true, contractId: true },
          take: 1,
        }),
      ]);
      if (otherContractRefs.length > 0 || otherFulfillmentRefs.length > 0) {
        throw new ConflictException({
          error: '该证明文件已用于其他合同，不可重复挂接',
          code: 'PROOF_ASSET_ALREADY_BOUND',
        });
      }

      const write = await tx.contractFulfillment.updateMany({
        where: {
          id: fulfillment.id,
          contractId,
          status: { not: 'done' },
          proofAssetId: fulfillment.proofAssetId,
          contract: {
            supplierId: supplier.id,
            status: { in: ['signed', 'performing'] },
            signedAssetId: { not: null },
          },
        },
        data: { proofAssetId: asset.id },
      });
      if (write.count !== 1) {
        throw new ConflictException({ error: '履约节点状态或证明版本已变化，请刷新后重试', code: 'PROOF_VERSION_CHANGED' });
      }
      await tx.auditLog.create({
        data: {
          userId,
          action: 'CONTRACT_FULFILLMENT_PROOF_ATTACHED',
          resourceType: 'ContractFulfillment',
          resourceId: fulfillment.id,
          details: { contractId: contract.id, fulfillmentId: fulfillment.id, proofAssetId: asset.id },
        },
      });
      const updated = await tx.contractFulfillment.findUnique({ where: { id: fulfillment.id } });
      if (!updated) {
        throw new NotFoundException({ error: '履约节点不存在', code: 'FULFILLMENT_NOT_FOUND' });
      }
      return updated;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  private awardReceiptNo(deliveryId: string): string {
    const suffix = deliveryId.replace(/[^a-zA-Z0-9]/g, '').slice(-12).toUpperCase();
    return `AL-${suffix || 'RECEIPT'}`;
  }

  /**
   * #101（2026-11-12）：TB-回执号生成（TB-yyyymmdd-NNN，≤3 次撞号查重——同日随机三位数碰撞窗口收敛）。
   * 抽自投递事务 create 分支的两处同款循环；update 分支（名册行先于投递存在时）补号同用。
   */
  private async nextBidReceiptNo(tx: Prisma.TransactionClient, now: Date): Promise<string> {
    let receiptNo = '';
    for (let tryNo = 0; tryNo < 3; tryNo++) {
      receiptNo = `TB-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${String(Math.floor(Math.random() * 999)).padStart(3, '0')}`;
      const clash = await tx.bidSupplier.findFirst({ where: { receiptNo }, select: { id: true } });
      if (!clash) break;
    }
    return receiptNo;
  }

  private awardNotificationLink(deliveryId: string): string {
    return `/award-letters?deliveryId=${encodeURIComponent(deliveryId)}`;
  }

  private parseAwardDeliveryVersion(expectedDeliveredAt: string): Date {
    const version = new Date(expectedDeliveredAt);
    if (!expectedDeliveredAt || !Number.isFinite(version.getTime())) {
      throw new BadRequestException({
        error: '缺少有效的通知书版本',
        code: 'AWARD_LETTER_VERSION_REQUIRED',
      });
    }
    return version;
  }

  private assertAwardLetterVersion(
    record: { letterAssetId: string | null; deliveredAt: Date | null },
    expectedLetterAssetId: string,
    expectedDeliveredAt: Date,
  ) {
    if (!record.letterAssetId) {
      throw new ConflictException({
        error: '通知书未附加实际文件，不可签收',
        code: 'AWARD_LETTER_ASSET_REQUIRED',
      });
    }
    if (
      !expectedLetterAssetId?.trim()
      || record.letterAssetId !== expectedLetterAssetId.trim()
      || !record.deliveredAt
      || record.deliveredAt.getTime() !== expectedDeliveredAt.getTime()
    ) {
      throw new ConflictException({
        error: '中标通知书版本已变更，请刷新并重新查看',
        code: 'AWARD_LETTER_VERSION_CHANGED',
      });
    }
  }

  private async resolveAwardLetterNotification(userId: string, deliveryId: string) {
    await this.notificationService.resolveActionableForUser(
      userId,
      'AWARD_LETTER',
      this.awardNotificationLink(deliveryId),
    ).catch(() => {});
  }

  async listMyAwardLetters(userId: string) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!supplier) {
      throw new BadRequestException({ error: '供应商信息不存在', code: 'SUPPLIER_NOT_FOUND' });
    }
    const bidSuppliers = await this.prisma.bidSupplier.findMany({
      where: { supplierId: supplier.id },
      select: { id: true },
    });
    if (bidSuppliers.length === 0) return [];

    const deliveries = await this.prisma.awardLetterDelivery.findMany({
      where: { supplierId: { in: bidSuppliers.map((item) => item.id) } },
      orderBy: { createdAt: 'desc' },
      include: { project: { select: { id: true, name: true, projectCode: true } } },
    });
    const assetIds = deliveries
      .map((item) => item.letterAssetId)
      .filter((id): id is string => Boolean(id));
    const assets = assetIds.length
      ? await this.prisma.fileAsset.findMany({
          where: { id: { in: assetIds } },
          select: { id: true, originalName: true, mimeType: true, size: true, sha256: true },
        })
      : [];
    const assetById = new Map(assets.map((asset) => [asset.id, asset]));

    return deliveries.map((delivery) => ({
      ...delivery,
      receiptNo: this.awardReceiptNo(delivery.id),
      letterAsset: delivery.letterAssetId ? assetById.get(delivery.letterAssetId) ?? null : null,
    }));
  }

  private async assertOwnedAwardLetter(userId: string, deliveryId: string) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!supplier) {
      throw new BadRequestException({ error: '供应商信息不存在', code: 'SUPPLIER_NOT_FOUND' });
    }
    const record = await this.prisma.awardLetterDelivery.findUnique({ where: { id: deliveryId } });
    if (!record) {
      throw new NotFoundException({ error: '通知书不存在', code: 'AWARD_LETTER_NOT_FOUND' });
    }
    const owner = await this.prisma.bidSupplier.findFirst({
      where: { id: record.supplierId, supplierId: supplier.id },
      select: { id: true },
    });
    if (!owner) {
      throw new ForbiddenException({ error: '无权访问此通知书', code: 'AWARD_LETTER_FORBIDDEN' });
    }
    return record;
  }

  async markAwardLetterReceived(
    userId: string,
    deliveryId: string,
    expectedLetterAssetId: string,
    expectedDeliveredAt: string,
  ) {
    const record = await this.assertOwnedAwardLetter(userId, deliveryId);
    const deliveryVersion = this.parseAwardDeliveryVersion(expectedDeliveredAt);
    this.assertAwardLetterVersion(record, expectedLetterAssetId, deliveryVersion);
    if (record.receivedAt) {
      return { received: true, receivedAt: record.receivedAt, receiptNo: this.awardReceiptNo(record.id) };
    }
    const receivedAt = new Date();
    const claim = await this.prisma.awardLetterDelivery.updateMany({
      where: {
        id: record.id,
        letterAssetId: expectedLetterAssetId.trim(),
        deliveredAt: deliveryVersion,
        receivedAt: null,
      },
      data: { receivedAt },
    });
    if (claim.count === 0) {
      const persisted = await this.prisma.awardLetterDelivery.findUnique({ where: { id: record.id } });
      if (!persisted) {
        throw new NotFoundException({ error: '通知书不存在', code: 'AWARD_LETTER_NOT_FOUND' });
      }
      this.assertAwardLetterVersion(persisted, expectedLetterAssetId, deliveryVersion);
      if (persisted.receivedAt) {
        return { received: true, receivedAt: persisted.receivedAt, receiptNo: this.awardReceiptNo(record.id) };
      }
      throw new ConflictException({
        error: '中标通知书版本已变更，请刷新并重新查看',
        code: 'AWARD_LETTER_VERSION_CHANGED',
      });
    }
    return { received: true, receivedAt, receiptNo: this.awardReceiptNo(record.id) };
  }

  async signAwardLetter(
    userId: string,
    deliveryId: string,
    expectedLetterAssetId: string,
    expectedDeliveredAt: string,
  ) {
    const record = await this.assertOwnedAwardLetter(userId, deliveryId);
    const deliveryVersion = this.parseAwardDeliveryVersion(expectedDeliveredAt);
    this.assertAwardLetterVersion(record, expectedLetterAssetId, deliveryVersion);
    if (record.signedAt) {
      await this.resolveAwardLetterNotification(userId, record.id);
      return { ...record, receiptNo: this.awardReceiptNo(record.id) };
    }
    if (!record.receivedAt) {
      throw new ConflictException({
        error: '请先查看通知书文件再签收',
        code: 'AWARD_LETTER_NOT_RECEIVED',
      });
    }
    const signedAt = new Date();
    const claim = await this.prisma.awardLetterDelivery.updateMany({
      where: {
        id: record.id,
        letterAssetId: expectedLetterAssetId.trim(),
        deliveredAt: deliveryVersion,
        signedAt: null,
        receivedAt: { not: null },
      },
      data: { signedAt, signedBy: userId },
    });
    if (claim.count === 0) {
      const persisted = await this.prisma.awardLetterDelivery.findUnique({ where: { id: record.id } });
      if (!persisted) {
        throw new NotFoundException({ error: '通知书不存在', code: 'AWARD_LETTER_NOT_FOUND' });
      }
      this.assertAwardLetterVersion(persisted, expectedLetterAssetId, deliveryVersion);
      if (persisted.signedAt) {
        await this.resolveAwardLetterNotification(userId, record.id);
        return { ...persisted, receiptNo: this.awardReceiptNo(record.id) };
      }
      if (!persisted.receivedAt) {
        throw new ConflictException({
          error: '请先查看通知书文件再签收',
          code: 'AWARD_LETTER_NOT_RECEIVED',
        });
      }
      throw new ConflictException({
        error: '中标通知书版本已变更，请刷新并重新查看',
        code: 'AWARD_LETTER_VERSION_CHANGED',
      });
    }
    await this.resolveAwardLetterNotification(userId, record.id);
    return {
      ...record,
      signedAt,
      signedBy: userId,
      receiptNo: this.awardReceiptNo(record.id),
    };
  }

  private readonly logger = new Logger(SupplierPortalService.name);

  /* W11-①（CTS A-101）：投标回执 SM2 签名（防抵赖） */

  /** 规范化回执负载（稳定键序，客户端签名与服务端验签共用同一串）。 */
  private canonicalReceiptPayload(payload: Record<string, unknown>): string {
    const keys = Object.keys(payload).sort();
    return JSON.stringify(keys.reduce((acc, k) => { acc[k] = payload[k]; return acc; }, {} as Record<string, unknown>));
  }

  /** 回执/开标确认共用签署守卫（D5 口径统一，2026-09-17）：本供应商唯一 ACTIVE SupplierCert
   *  （一证一 ACTIVE 由 bindCert 保证）。错误码保持 SM2_PUBLIC_KEY_MISSING（前端分支依赖）。
   *  不再读 Supplier.sm2PublicKey 旧列——revokeCert 不清旧列，旧列放行会让已撤销证书继续可签
   *  （与主链 2026-08 收紧口径对齐）。历史签名复验不受此收紧影响（走 D4 签时快照/旧列回退）。 */
  private async findActiveCertForSigning(supplierId: string, context: 'verify' | 'sign') {
    const cert = await this.prisma.supplierCert.findFirst({ where: { supplierId, bindingStatus: 'ACTIVE' } });
    if (!cert) {
      throw new BadRequestException({
        error: context === 'verify'
          ? '核验失败：未找到有效绑定证书，请先在「证书与U盾」页绑定'
          : '未找到有效绑定证书（U盾），请先在「证书与U盾」页绑定',
        code: 'SM2_PUBLIC_KEY_MISSING',
      });
    }
    return cert;
  }

  /** 取回执待签负载（供应商本人；负载以 DB 为准重建，不信任客户端传入）。 */
  async getReceiptPayloadFor(submissionId: string, supplierId: string) {
    const sub = await this.prisma.supplierBidSubmission.findUnique({ where: { id: submissionId } });
    if (!sub || sub.supplierId !== supplierId) {
      throw new ForbiddenException({ error: '回执归属校验失败', code: 'NOT_YOUR_SUBMISSION' });
    }
    await this.findActiveCertForSigning(supplierId, 'verify');
    const envelope = sub.envelope as { fieldsCommit?: string } | null;
    // dual-v3（Task6，附录 §5.C）：revision/envelopeHash/serverSubmittedAt/receiptNo 进签。
    // envelopeHash 锚点=当前版本快照（SubmissionVersion），无快照（旧轨/草稿）回退 fileHash。
    // receiptNo 存 BidSupplier（名册级，投递时生成）——接收时间以服务端 serverSubmittedAt 为准。
    const receiptNo = (await this.prisma.bidSupplier.findFirst({
      where: { projectId: sub.projectId, supplierId },
      select: { receiptNo: true },
    }))?.receiptNo ?? null;
    const versionRow = sub.revision > 0
      ? await this.prisma.submissionVersion.findUnique({
          where: { submissionId_revision: { submissionId: sub.id, revision: sub.revision } },
          select: { envelopeHash: true },
        })
      : null;
    const payload = {
      version: 1,
      purpose: 'submission-receipt',
      submissionId: sub.id,
      projectId: sub.projectId,
      supplierId: sub.supplierId,
      revision: sub.revision,
      envelopeHash: versionRow?.envelopeHash ?? sub.fileHash ?? null,
      serverSubmittedAt: (sub.serverSubmittedAt ?? sub.submittedAt ?? sub.createdAt).toISOString(),
      receiptNo,
      // 旧轨展示字段保留（核验面板 filesCommit 展示）——客户端签服务端返回的 canonical 全串，
      // 键集对旧字段无敏感（canonical 由本方法唯一产出）。
      filesCommit: envelope?.fieldsCommit ?? sub.fileHash ?? null,
      receivedAt: sub.createdAt.toISOString(),
    };
    return { payload, canonical: this.canonicalReceiptPayload(payload) };
  }

  /** 提交回执签名：服务端重建负载 → 验签 → 存档（幂等）。
   *  dual-v3（Task6）：operationId+signP7 → CaVerificationService P7 验签（attached-P7
   *  原文比对=World B 唯一绑定），证据含 certSn/certPublicKey（D4 签时快照）与 revision
   *  （submissionId+revision 键控幂等——撤回重投 revision 推进后新回执可签）。 */
  async signSubmissionReceipt(
    submissionId: string,
    supplierId: string,
    signature: string,
    v3?: { operationId?: string; signatureFormat?: string; signP7?: string },
  ) {
    // 幂等分支把整行回给供应商——submittedIp 是内部管理面字段，查询层剔除（IP 不对供应商透出）
    const sub = await this.prisma.supplierBidSubmission.findUnique({
      where: { id: submissionId },
      omit: { submittedIp: true },
    });
    if (!sub || sub.supplierId !== supplierId) {
      throw new ForbiddenException({ error: '回执归属校验失败', code: 'NOT_YOUR_SUBMISSION' });
    }
    // 幂等：v3 按 submissionId+revision 键控；存量记录（无 revision 字段）维持旧幂等语义
    const archived = sub.receiptSignature as { revision?: number } | null;
    if (archived && (archived.revision === undefined || archived.revision === sub.revision)) {
      return sub;
    }
    const { payload, canonical } = await this.getReceiptPayloadFor(submissionId, supplierId);

    // ── SCCA dual-v3 轨（Task6）：P7 验签在写库前 ──
    if (v3?.operationId && v3?.signatureFormat === 'scca-pkcs7-base64' && v3?.signP7) {
      const op = await this.prisma.caOperation.findUnique({ where: { id: v3.operationId } });
      if (!op || op.subjectId !== supplierId) {
        throw new BadRequestException({ error: '操作不存在或非本人', code: 'OPERATION_INVALID' });
      }
      if (op.purpose !== 'receipt') {
        throw new BadRequestException({ error: `purpose='${op.purpose}' 非 receipt`, code: 'PURPOSE_MISMATCH' });
      }
      if (op.status !== 'PAYLOAD_READY') {
        throw new ConflictException({ error: '操作已提交或已失效，请重新发起', code: 'OPERATION_NOT_COMMITTABLE' });
      }
      const binding = await this.prisma.supplierCert.findFirst({
        where: { supplierId, bindingStatus: 'ACTIVE', credentialScheme: 'scca-pkcs7' },
        include: { signingCaCertificate: true },
      });
      if (!binding?.signingCaCertificate) {
        throw new BadRequestException({ error: '尚未绑定 CA 证书（U盾），请先在「证书与U盾」页完成绑定后重试', code: 'CA_NOT_BOUND' });
      }
      const verification = await this.caVerificationService!.verifySignature({
        p7B64: v3.signP7,
        expectedToSign: canonical,
        purpose: 'bind',
        expectedSignCert: {
          serialHex: binding.signingCaCertificate.serialHex,
          sha256: binding.signingCaCertificate.sha256Fingerprint,
        },
      });
      if (!verification.ok) {
        throw new BadRequestException({ error: verificationFailedMessage('回执签名', verification.code), code: verification.code });
      }
      const now = new Date();
      return this.prisma.$transaction(async (tx) => {
        const receiptSignature = {
          payload,
          signature: v3.signP7!,
          algorithm: 'scca-pkcs7-base64',
          verifiedAt: now.toISOString(),
          certSn: binding.certSn,
          certPublicKey: binding.publicKey, // D4 签时快照：换绑/撤销/过期均不影响事后复验
          revision: sub.revision,
          envelopeHash: payload.envelopeHash,
        };
        await tx.supplierBidSubmission.update({
          where: { id: submissionId },
          data: { receiptSignature, receiptSignedAt: now },
        });
        // I2：CAS commit（PAYLOAD_READY→COMMITTED 单次——重放 count=0 即 409）
        const commit = await tx.caOperation.updateMany({
          where: { id: v3.operationId!, status: 'PAYLOAD_READY' },
          data: { status: 'COMMITTED', result: { success: true, submissionId, revision: sub.revision } as any },
        });
        if (commit.count === 0) {
          throw new ConflictException({ error: '操作已被提交，请重新发起', code: 'OPERATION_NOT_COMMITTABLE' });
        }
        return { success: true as const, revision: sub.revision, receiptSignature };
      });
    }

    // I8（评审）：v3 轨不降级——已绑 SCCA 盾的 v3 投递，回执必须 P7 强签（A-101 防抵赖）；
    // 免签兼容分支仅保留给 legacy/dual-v2 行
    if (sub.envelopeVersion === 'dual-v3') {
      throw new BadRequestException({ error: '回执须以 U盾 P7 签名签署', code: 'RECEIPT_P7_REQUIRED' });
    }

    // SCCA 全面适配（2026-10-14）：旧轨免签——signature 空则跳过验签，证据标记 unsigned-legacy
    let cert: { certSn: string; publicKey: string } | null = null;
    if (signature) {
      cert = await this.findActiveCertForSigning(supplierId, 'sign');
      const valid = this.signatureService.verify(canonical, signature, cert.publicKey);
      if (!valid) {
        throw new BadRequestException({ error: '回执签名验证失败（SM2）', code: 'RECEIPT_SIGNATURE_INVALID' });
      }
    }
    return this.prisma.supplierBidSubmission.update({
      where: { id: submissionId },
      omit: { submittedIp: true }, // 旧轨分支同样整行回给供应商
      data: {
        // D4 签时快照：certSn+certPublicKey 随证据存档——换绑/撤销/过期均不影响事后复验
        receiptSignature: {
          payload,
          signature: signature || null,
          algorithm: signature ? 'SM2/SM3' : 'unsigned-legacy',
          verifiedAt: signature ? new Date().toISOString() : null,
          certSn: cert?.certSn ?? null,
          certPublicKey: cert?.publicKey ?? null,
        },
        receiptSignedAt: new Date(),
      },
    });
  }

  /** 回执重验签（核验面板）：以存档 payload 重建 canonical → 复验 SM2 签名（只读，不落库）。 */
  async verifySubmissionReceipt(submissionId: string, supplierId: string) {
    const sub = await this.prisma.supplierBidSubmission.findUnique({ where: { id: submissionId } });
    if (!sub || sub.supplierId !== supplierId) {
      throw new ForbiddenException({ error: '回执归属校验失败', code: 'NOT_YOUR_SUBMISSION' });
    }
    const sig = sub.receiptSignature as
      | { payload?: Record<string, unknown>; signature?: string; algorithm?: string; verifiedAt?: string; certSn?: string; certPublicKey?: string }
      | null;
    if (!sig?.payload || !sig.signature) return { signed: false as const };
    const algorithm = sig.algorithm ?? 'SM2/SM3';
    const archivedVerifiedAt = sig.verifiedAt ?? null;
    // D4 复验口径：优先签时快照公钥（换绑/撤销/过期后仍可复验）；存量记录（2026-09-17 前签署，
    // 无快照）回退 Supplier.sm2PublicKey 旧列——两者皆缺才报确定性状态（不按异常处理）。
    const snapshotKey = typeof sig.certPublicKey === 'string' ? sig.certPublicKey : null;
    const legacyKey = snapshotKey
      ? null
      : ((await this.prisma.supplier.findUnique({ where: { id: supplierId }, select: { sm2PublicKey: true } }))?.sm2PublicKey ?? null);
    const verifyKey = snapshotKey ?? legacyKey;
    if (!verifyKey || !this.signatureService.isValidPublicKey(verifyKey)) {
      return { signed: true as const, verified: false as const, reason: 'SM2_PUBLIC_KEY_MISSING', algorithm, archivedVerifiedAt };
    }
    const verified = this.signatureService.verify(this.canonicalReceiptPayload(sig.payload), sig.signature, verifyKey);
    return { signed: true as const, verified, algorithm, archivedVerifiedAt, certSn: sig.certSn ?? null };
  }

  /**
   * 校验投标文件归属：引用的 FileAsset 必须存在、由当前用户上传、且分类为 bid_document。
   * 防止供应商盗用他人/其他分类文件作为投标文件。
   */
  private async assertBidFileAssetsOwnedByUser(userId: string, assetIds: (string | undefined | null)[]) {
    const ids = Array.from(new Set(assetIds.filter((id): id is string => !!id)));
    if (ids.length === 0) return;
    const assets = await this.prisma.fileAsset.findMany({ where: { id: { in: ids } } });
    if (assets.length !== ids.length) {
      throw new BadRequestException({ error: '投递文件不存在', code: 'FILE_NOT_FOUND' });
    }
    const invalid = assets.find(a => a.uploaderId !== userId || a.category !== 'bid_document');
    if (invalid) {
      throw new BadRequestException({
        error: '投递文件无权使用或分类错误',
        code: invalid.uploaderId !== userId ? 'FILE_NOT_OWNED' : 'INVALID_BID_FILE',
      });
    }
  }

  // Profile

  async getMyProfile(userId: string) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { userId },
      include: {
        user: { select: { id: true, username: true, displayName: true, email: true, isActive: true } },
        classification: true,
        contacts: { orderBy: { isPrimary: 'desc' } },
        qualifications: { orderBy: { createdAt: 'desc' } },
        bankAccounts: { orderBy: { createdAt: 'asc' } },
        performances: { orderBy: { createdAt: 'desc' } },
        _count: { select: { evaluations: true, changeRecords: true } },
      },
    });
    if (!supplier) throw new BadRequestException({ error: '供应商信息不存在', code: 'NOT_FOUND' });
    // 本人自视明文（等保+密评）：PII 密文列拆封（本人数据本人可见，不入揭示审计）
    return {
      ...supplier,
      user: supplier.user ? { ...supplier.user, email: openPii(supplier.user.email) } : supplier.user,
      legalPersonIdCard: openPii(supplier.legalPersonIdCard),
      legalPersonPhone: openPii(supplier.legalPersonPhone),
      contacts: supplier.contacts.map(c => ({ ...c, phone: openPii(c.phone), idCard: openPii(c.idCard), email: openPii(c.email) })),
      bankAccounts: supplier.bankAccounts.map(b => ({ ...b, accountNo: openPii(b.accountNo) })),
    };
  }

  async getMyStatus(userId: string) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { userId },
      select: {
        id: true, name: true, status: true,
        returnReason: true, rejectReason: true,
        createdAt: true, updatedAt: true,
        isTemporary: true, temporaryExpiresAt: true,
      },
    });
    if (!supplier) throw new BadRequestException({ error: '供应商信息不存在', code: 'NOT_FOUND' });
    return supplier;
  }

  // CA 证书绑定（双信封 v2：DN↔企业名校验 + 回填 sm2PublicKey）

  /**
   * 绑定供应商 CA 证书（U盾枚举后由前端 POST 证书信息）。
   * 校验链：公钥格式（04+128hex）→ DN 的 CN 归一化后须包含注册企业名归一化串 → certSn 全局占用 → 有效期（可选：ISO 可解析/未过期/区间合法）。
   * 成功事务：本供应商旧 ACTIVE 证书转 REVOKED（一证一 ACTIVE，换证/挂失语义）→ 建/复用证书行 →
   * 回填 Supplier.sm2PublicKey（存量列，激活 SM2 验签）。
   */
  async bindCert(
    supplierId: string,
    input: {
      certSn?: string; certDn?: string; publicKey?: string; alg?: string; notBefore?: string; expiresAt?: string;
      /** X.509 真证书轨（阶段1）：DER base64——携带即切换为「DER 唯一事实源」分支 */
      rawCert?: string;
      /** PoP（证明持有私钥）：challenge 端点下发的 nonce + adapter.sign(nonce) 签名 hex */
      popNonce?: string; popSignature?: string;
    },
  ) {
    let { certSn, certDn, publicKey } = input;
    const { alg } = input;
    let validityNotBefore: Date | undefined;
    let validityExpiresAt: Date | undefined;
    // X.509 轨落库增量列（mock 轨保持默认：null/'mock'）
    let rawCert: string | null = null;
    let issuerDn: string | null = null;
    let certSource = 'mock';

    if (input.rawCert) {
      // ── X.509 真证书轨：DER 解析为唯一事实源，声明值仅交叉校验（防前端谎报） ──
      let parsed;
      try {
        parsed = parseCertificate(Buffer.from(input.rawCert, 'base64'));
      } catch {
        throw new BadRequestException({ error: '证书解析失败（非法 DER/X.509 结构）', code: 'INVALID_CERT' });
      }
      if (parsed.spkiAlgOid !== OID_SM2_ECC) {
        throw new BadRequestException({ error: `仅支持 SM2 证书（检测到公钥算法 OID ${parsed.spkiAlgOid}）`, code: 'CERT_ALG_UNSUPPORTED' });
      }
      // X-P2-08（2026-09-29 审查修复）：声明值交叉校验归一——DER 解析端 serialHex 强制大写、
      // DN 为 RFC4514/序串/空格格式敏感原样输出，严格 === 会让真盾轨在 hex 大小写惯例或 DN
      // 毫厘格式差上 CERT_FIELDS_MISMATCH 误拒（当前 CertInfo 无 rawCert 尚不可达，潜伏契约陷阱）。
      // publicKey 已有 toLowerCase 先例，照此归一。
      const normHex = (v: string) => v.trim().toLowerCase();
      const normDn = (v: string) => v.trim().replace(/\s+/g, ' ');
      if ((input.certSn && normHex(input.certSn) !== normHex(parsed.serialHex)) ||
          (input.publicKey && input.publicKey.toLowerCase() !== parsed.publicKeyHex) ||
          (input.certDn && normDn(input.certDn) !== normDn(parsed.subjectDn))) {
        throw new BadRequestException({ error: '声明证书字段与 DER 内容不一致', code: 'CERT_FIELDS_MISMATCH' });
      }
      certSn = parsed.serialHex;
      certDn = parsed.subjectDn;
      publicKey = parsed.publicKeyHex;
      validityNotBefore = parsed.notBefore;
      validityExpiresAt = parsed.notAfter;
      rawCert = input.rawCert;
      issuerDn = parsed.issuerDn;
      certSource = 'x509';
      if (validityExpiresAt && validityExpiresAt.getTime() <= Date.now()) {
        throw new BadRequestException({
          error: '该证书已过期，无法绑定——请换发新证书后在「证书与U盾」页重新绑定',
          code: 'BIND_CERT_EXPIRED',
        });
      }
      // 链闸（有锚即校验；CERT_CHAIN_ENFORCE=false 降级为告警放行——灰度开关）
      const store = SupplierPortalService.loadTrustStore();
      if (!store.isEmpty) {
        const r = store.verifyChain(parsed);
        if (!r.ok) {
          const err = { error: `证书链校验未通过：${r.message ?? r.code}`, code: 'CERT_UNTRUSTED' };
          if (process.env.CERT_CHAIN_ENFORCE === 'false') {
            this.logger.warn(`[cert-chain] 告警放行（CERT_CHAIN_ENFORCE=false）：${err.error}`);
          } else {
            throw new BadRequestException(err);
          }
        }
      } else {
        this.logger.log('[cert-chain] 信任锚目录为空，链校验未启用（mock 兼容期）');
      }
      // PoP 必备（真证书轨——堵声明式绑定漏洞）
      await this.verifyCertPop(supplierId, publicKey!, input.popNonce, input.popSignature, true);
    } else {
      // ── mock 轨：声明式（存量行为，供应商「证书与U盾」页现状） ──
      if (!certSn || !certDn || !publicKey) {
        throw new BadRequestException({ error: '请填写完整证书信息', code: 'MISSING_FIELDS' });
      }
      // 公钥格式校验：复用注入的 SignatureService.isValidPublicKey（与验签同一口径，杜绝正则复制漂移）
      if (!this.signatureService.isValidPublicKey(publicKey)) {
        throw new BadRequestException({ error: 'SM2 公钥格式无效（须为 04 开头的 130 位十六进制）', code: ERR_PUBLIC_KEY_INVALID_SUPPLIER });
      }

      // D1v2/D2：证书有效期（可选——mock 新证书带 60 天，存量介质/旧中间件实例不带=长期）。
      // 时点闸门①（绑定）：已过期证书拒绑；区间非法（非 ISO / notBefore>expiresAt）拒收。
      const parseValidityDate = (v: string | undefined): Date | undefined => {
        if (v === undefined || v === null || v === '') return undefined;
        const d = new Date(v);
        if (Number.isNaN(d.getTime())) {
          throw new BadRequestException({ error: '证书有效期格式非法（须为 ISO 8601）', code: 'INVALID_VALIDITY' });
        }
        return d;
      };
      validityNotBefore = parseValidityDate(input.notBefore);
      validityExpiresAt = parseValidityDate(input.expiresAt);
      if (validityExpiresAt && validityExpiresAt.getTime() <= Date.now()) {
        throw new BadRequestException({
          error: '该证书已过期，无法绑定——请换发新证书后在「证书与U盾」页重新绑定',
          code: 'BIND_CERT_EXPIRED',
        });
      }
      if (validityNotBefore && validityExpiresAt && validityNotBefore.getTime() > validityExpiresAt.getTime()) {
        throw new BadRequestException({ error: '证书有效期区间非法（起晚于止）', code: 'INVALID_VALIDITY' });
      }
      // PoP 可选：带 nonce 必验；CERT_POP_REQUIRED=true 时对 mock 轨也强制（前端切换后启用）
      if (input.popNonce || input.popSignature || process.env.CERT_POP_REQUIRED === 'true') {
        await this.verifyCertPop(supplierId, publicKey, input.popNonce, input.popSignature, process.env.CERT_POP_REQUIRED === 'true');
      }
    }
    // 双轨汇合后的类型收口（两轨均已保证非空——mock 轨上面已抛，x509 轨来自 DER 解析）
    if (!certSn || !certDn || !publicKey) {
      throw new BadRequestException({ error: '请填写完整证书信息', code: 'MISSING_FIELDS' });
    }

    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
      select: { id: true, name: true },
    });
    if (!supplier) throw new BadRequestException({ error: '供应商信息不存在', code: 'NOT_FOUND' });

    const cn = extractDnCn(certDn);
    if (!cn || !normalizeCn(cn).includes(normalizeCn(supplier.name))) {
      throw new BadRequestException({ error: '证书主体（CN）与注册企业名称不一致', code: 'DN_MISMATCH' });
    }

    const existing = await this.prisma.supplierCert.findUnique({ where: { certSn } });
    if (existing && (existing.bindingStatus === 'ACTIVE' || existing.supplierId !== supplierId)) {
      throw new ConflictException({ error: '该证书序列号已被绑定', code: 'CERT_SN_EXISTS' });
    }
    // 同号复用只认旧方式绑定行（2026-12-16）：CA 绑定行的序列号供应商自己读得到，照同号提交的话
    // 下面会把已撤销的 CA 绑定行「原行复用、置回生效」——不验密码、不过在途门禁就复活了
    if (existing && existing.credentialScheme !== 'legacy-raw-sm2') {
      throw new ConflictException({ error: '该序列号属于 CA 证书绑定记录，不能用此方式绑定', code: 'CA_BINDING_ROW_PROTECTED' });
    }

    const now = new Date();
    try {
      const cert = await this.prisma.$transaction(async (tx) => {
        // 生效中有 CA 证书绑定时，旧方式不能再绑（2026-12-16）：下面「旧 ACTIVE → REVOKED」会把 CA 绑定
        // 一并撤掉，绕开取消绑定的密码验证与在途门禁
        const caActive = await tx.supplierCert.findFirst({
          where: { supplierId, bindingStatus: 'ACTIVE', credentialScheme: 'scca-pkcs7' },
          select: { id: true },
        });
        if (caActive) {
          throw new ConflictException({ error: '当前账号已绑定 CA 证书，不能用此方式绑定', code: 'CA_BINDING_ACTIVE' });
        }
        // 一证一 ACTIVE：旧 ACTIVE 证书先 REVOKED（同一供应商）——只撤旧方式绑定行
        await tx.supplierCert.updateMany({
          where: { supplierId, bindingStatus: 'ACTIVE', credentialScheme: 'legacy-raw-sm2' },
          data: { bindingStatus: 'REVOKED', revokedAt: now },
        });
        // certSn 列全局唯一：本供应商已撤销的同号证书复用原行置回 ACTIVE，否则新建
        // 同号复用置回 ACTIVE：有效期以本次绑定为准（未携带即清空=长期），提醒档位重置（新绑定生命周期）
        const row = existing
          ? await tx.supplierCert.update({
              where: { id: existing.id },
              data: {
                certDn,
                publicKey,
                alg: alg ?? 'SM2',
                bindingStatus: 'ACTIVE',
                boundAt: now,
                revokedAt: null,
                notBefore: validityNotBefore ?? null,
                expiresAt: validityExpiresAt ?? null,
                expiryNotifyStage: 0,
                rawCert,
                issuerDn,
                certSource,
              },
            })
          : await tx.supplierCert.create({
              data: {
                supplierId,
                certSn,
                certDn,
                publicKey,
                alg: alg ?? 'SM2',
                notBefore: validityNotBefore,
                expiresAt: validityExpiresAt,
                rawCert,
                issuerDn,
                certSource,
              },
            });
        // 绑定即激活验签公钥（存量列）
        await tx.supplier.update({ where: { id: supplierId }, data: { sm2PublicKey: publicKey } });
        return row;
      });
      return { cert };
    } catch (err: any) {
      // 并发竞态（镜像 submitBid 的 try-create-catch 模式）：两请求双双越过 findUnique
      // 前置检查后，在 certSn @unique 上撞 P2002 → 转 409 锁定语义，杜绝裸 500
      if (err?.code === 'P2002') {
        throw new ConflictException({ error: '该证书序列号已被绑定', code: 'CERT_SN_EXISTS' });
      }
      throw err;
    }
  }

  /**
   * PoP（Proof of Possession）：验证供应商持有证书对应私钥。
   * 挑战 nonce 由 issueCertBindChallenge 下发（Redis 5min TTL），客户端经
   * UKeyAdapter.sign(nonce) 签名后随绑定请求回传；一次性消费（del）。
   * 签名验证走 SignatureService.verify——与盾 /sign 端点同参 {hash:true}，
   * mock 中间件与真 CA 客户端同构。
   */
  private async verifyCertPop(
    supplierId: string,
    publicKey: string,
    popNonce: string | undefined,
    popSignature: string | undefined,
    required: boolean,
  ): Promise<void> {
    if (!popNonce || !popSignature) {
      if (required || popNonce || popSignature) {
        throw new BadRequestException({ error: '缺少私钥持有证明（popNonce/popSignature）', code: 'POP_REQUIRED' });
      }
      return;
    }
    const key = `ukey:pop:${supplierId}:${popNonce}`;
    const v = await this.redis.get(key).catch(() => null);
    if (!v) {
      throw new BadRequestException({ error: '挑战 nonce 不存在或已被使用', code: 'POP_NONCE_INVALID' });
    }
    await this.redis.del(key).catch(() => undefined);
    if (!this.signatureService.verify(popNonce, popSignature, publicKey)) {
      throw new BadRequestException({ error: '私钥持有证明失败：签名验证未通过', code: 'CERT_POP_FAILED' });
    }
  }

  /** 绑定挑战 nonce（32 字节随机 hex，Redis 300s TTL，一次性消费） */
  async issueCertBindChallenge(supplierId: string): Promise<{ nonce: string; expiresIn: number }> {
    const nonce = crypto.randomBytes(32).toString('hex');
    const expiresIn = 300;
    await this.redis.set(`ukey:pop:${supplierId}:${nonce}`, '1', 'EX', expiresIn);
    return { nonce, expiresIn };
  }

  /** 信任锚缓存（按目录路径键控——env 切换目录后自动重载；目录内容变更需重启） */
  private static trustStoreCache: { dir: string; store: TrustStore } | null = null;
  private static loadTrustStore(): TrustStore {
    const dir = process.env.TRUSTED_CA_DIR ?? '';
    if (!dir) return TrustStore.load('');
    if (SupplierPortalService.trustStoreCache?.dir === dir) return SupplierPortalService.trustStoreCache.store;
    const store = TrustStore.load(dir);
    SupplierPortalService.trustStoreCache = { dir, store };
    return store;
  }

  /**
   * 本供应商已绑定证书列表（「证书与U盾」页：换证/解绑 UI 需要行 id 与绑定状态，
   * 跨浏览器/跨机器导入介质后据此恢复绑定态展示）。
   */
  async listMyCerts(supplierId: string) {
    return this.prisma.supplierCert.findMany({
      where: { supplierId },
      orderBy: [{ bindingStatus: 'asc' }, { boundAt: 'desc' }],
    });
  }

  /**
   * 解绑/换证：证书置 REVOKED + revokedAt。
   * 响应附 pendingSubmissions = 依赖该 certSn 的未开标提交数（envelope 存 certSn 快照，
   * 旧标书仍需旧证书解密——UI 据此警示「须保留旧 U盾证书」）。
   */
  async revokeCert(supplierId: string, certId: string) {
    const cert = await this.prisma.supplierCert.findUnique({ where: { id: certId } });
    if (!cert) throw new BadRequestException({ error: '证书不存在', code: 'NOT_FOUND' });
    if (cert.supplierId !== supplierId) {
      throw new ForbiddenException({ error: '无权操作此证书', code: 'FORBIDDEN' });
    }
    // 这个接口只留给旧方式绑定行（2026-12-16）。CA 证书绑定的取消要验登录密码、看在途业务，
    // 走 POST …/profile/cert/:id/revoke——在这里放行等于绕开两道闸。绑定方式认不出的同样拒绝。
    if (cert.credentialScheme !== 'legacy-raw-sm2') {
      throw new BadRequestException({ error: 'CA 证书绑定须在「证书与U盾」页面取消绑定', code: 'CA_BINDING_USE_UNBIND' });
    }
    // 幂等：已 REVOKED 直接返回统计，不重复写 revokedAt
    const updated = cert.bindingStatus === 'REVOKED'
      ? cert
      : await this.prisma.supplierCert.update({
          where: { id: certId },
          data: { bindingStatus: 'REVOKED', revokedAt: new Date() },
        });
    const pendingSubmissions = await this.prisma.supplierBidSubmission.count({
      where: {
        // Prisma Json path 过滤（envelope->>'certSn'）——certSn 全局唯一，无需再限 supplierId
        envelope: { path: ['certSn'], equals: cert.certSn },
      },
    });
    return { ...updated, pendingSubmissions };
  }

  /**
   * 管理方加密证书公钥公开查询（双信封 v2 投递端取用：供应商端用 active 公钥
   * 对 DEK 的 kadmin 分量做 SM2 外层加密，adminCertId 随 envelope 落库供轮转比对）。
   * bootstrap（AdminKeyService.ensureBootstrap）后 active 恒存在——409 仅兜底。
   */
  async getActiveAdminCert() {
    const cert = await this.prisma.adminEncryptionCert.findFirst({ where: { active: true } });
    if (!cert) {
      throw new ConflictException({ error: '管理方加密证书未初始化', code: 'ADMIN_CERT_MISSING' });
    }
    return { adminCertId: cert.id, publicKey: cert.publicKey, certDn: cert.certDn };
  }

  // Contacts

  async listContacts(supplierId: string) {
    const rows = await this.prisma.supplierContact.findMany({
      where: { supplierId },
      orderBy: { isPrimary: 'desc' },
    });
    // 本人自视明文（等保+密评）：PII 密文列拆封
    return rows.map(c => ({ ...c, phone: openPii(c.phone), idCard: openPii(c.idCard), email: openPii(c.email) }));
  }

  /** B3-2（2026-09-30）：临时供应商资料维护守卫——资料补全须走工作台「转为正式供应商」
   *  审批链（convertToRegular）。此前仅侧栏菜单隐藏：直敲 URL 即可经散点 CRUD/变更申请
   *  绕过转正审核写入联系人/资质，脏数据进入投标评审依据。 */
  private async assertNotTemporary(supplierId: string) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
      select: { isTemporary: true },
    });
    if (supplier?.isTemporary) {
      throw new BadRequestException({
        error: '临时供应商请通过工作台「转为正式供应商」提交并完善资料',
        code: 'TEMPORARY_USE_CONVERT',
      });
    }
  }

  async addContact(supplierId: string, dto: CreateContactDto) {
    await this.assertNotTemporary(supplierId); // B3-2
    // 联系人手机号唯一性（2026-10-14）：主联系人全局唯一 + 额外联系人供应商内唯一
    await assertContactPhonesUnique(this.prisma, {
      supplierId,
      contacts: [{ phone: dto.phone, isPrimary: dto.isPrimary }],
    });
    // 主联系人 = 账号（2026-10-14 稳健性）
    await assertPrimaryContactMatchesAccount(this.prisma, {
      supplierId,
      contacts: [{ phone: dto.phone, isPrimary: dto.isPrimary }],
    });
    // PII 国密密封 + 盲索引（等保+密评）；返回本人自视明文
    const created = await this.prisma.supplierContact.create({
      data: {
        supplierId,
        name: dto.name,
        phone: sealPii(dto.phone) as string,
        phoneIdx: blindIndexPii(dto.phone) ?? null, // 联系人手机号盲索引
        email: sealPii(dto.email) ?? null,
        isPrimary: dto.isPrimary,
        position: dto.position,
        gender: dto.gender,        // B4-2：维护端补写（完整度 +2）
        idCard: sealPii(dto.idCard) ?? null,        // B4-2：维护端补写（完整度 +2）
        idCardIdx: blindIndexPii(dto.idCard) ?? null,
      },
    });
    return { ...created, phone: dto.phone, email: dto.email, idCard: dto.idCard ?? null };
  }

  async updateContact(supplierId: string, contactId: string, dto: Partial<CreateContactDto>) {
    await this.assertNotTemporary(supplierId); // B3-2
    // 空 DTO 显性拒绝（2026-10-28 联系人「假成功」纵深）：全字段 optional 的条件更新
    // 遇空载荷会静默无操作并返回 200——此前供应商门户 api.put 漏 Content-Type 致后端
    // 恒收空 DTO，用户侧「提示更新成功但数据未变」。前端已修；此处保证同类缺陷显形为 400。
    const hasAnyField = [dto.name, dto.phone, dto.email, dto.isPrimary, dto.position, dto.gender, dto.idCard]
      .some((v) => v !== undefined);
    if (!hasAnyField) {
      throw new BadRequestException({ error: '未提供任何要更新的字段', code: 'EMPTY_UPDATE' });
    }
    const contact = await this.prisma.supplierContact.findUnique({ where: { id: contactId } });
    if (!contact || contact.supplierId !== supplierId) {
      throw new BadRequestException({ error: '联系人不存在', code: 'NOT_FOUND' });
    }
    // 联系人手机号唯一性（2026-10-14）：phone/isPrimary 变更时按「最终口径」查重（排除自身）
    if (dto.phone !== undefined || dto.isPrimary !== undefined) {
      const nextIsPrimary = dto.isPrimary !== undefined ? dto.isPrimary : contact.isPrimary;
      const nextPhone = dto.phone !== undefined ? dto.phone : (openPii(contact.phone) ?? '');
      await assertContactPhonesUnique(this.prisma, {
        supplierId,
        contacts: [{ phone: nextPhone, isPrimary: nextIsPrimary }],
        excludeContactId: contactId,
      });
      // 主联系人 = 账号（2026-10-14 稳健性）
      await assertPrimaryContactMatchesAccount(this.prisma, {
        supplierId,
        contacts: [{ phone: nextPhone, isPrimary: nextIsPrimary }],
      });
    }
    const updated = await this.prisma.supplierContact.update({
      where: { id: contactId },
      data: {
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.phone !== undefined && { phone: sealPii(dto.phone) as string, phoneIdx: blindIndexPii(dto.phone) ?? null }),      // PII 国密密封 + 盲索引
        ...(dto.email !== undefined && { email: sealPii(dto.email) ?? null }),
        ...(dto.isPrimary !== undefined && { isPrimary: dto.isPrimary }),
        ...(dto.position !== undefined && { position: dto.position }),
        ...(dto.gender !== undefined && { gender: dto.gender }),      // B4-2
        ...(dto.idCard !== undefined && { idCard: sealPii(dto.idCard) ?? null, idCardIdx: dto.idCard ? blindIndexPii(dto.idCard) : null }),      // B4-2：密封+盲索引同步
      },
    });
    // 本人自视明文回显
    return { ...updated, phone: openPii(updated.phone), email: openPii(updated.email), idCard: openPii(updated.idCard) };
  }

  async deleteContact(supplierId: string, contactId: string) {
    await this.assertNotTemporary(supplierId); // B3-2
    const contact = await this.prisma.supplierContact.findUnique({ where: { id: contactId } });
    if (!contact || contact.supplierId !== supplierId) {
      throw new BadRequestException({ error: '联系人不存在', code: 'NOT_FOUND' });
    }
    return this.prisma.supplierContact.delete({ where: { id: contactId } });
  }

  // Qualifications

  async listQualifications(supplierId: string) {
    return this.prisma.supplierQualification.findMany({
      where: { supplierId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async addQualification(supplierId: string, dto: CreateQualificationDto) {
    await this.assertNotTemporary(supplierId); // B3-2
    return this.prisma.supplierQualification.create({
      data: {
        supplierId,
        type: dto.type,
        name: dto.name,
        fileUrl: dto.fileUrl,
        validFrom: dto.validFrom ? new Date(dto.validFrom) : undefined,
        validTo: dto.validTo ? new Date(dto.validTo) : undefined,
      },
    });
  }

  async deleteQualification(supplierId: string, qualificationId: string) {
    await this.assertNotTemporary(supplierId); // B3-2
    const qualification = await this.prisma.supplierQualification.findUnique({
      where: { id: qualificationId },
    });
    if (!qualification || qualification.supplierId !== supplierId) {
      throw new BadRequestException({ error: '资质材料不存在', code: 'NOT_FOUND' });
    }
    // B4-2（2026-09-30）：注册必传材料删除保护——资质修改不走审核（即删即生效），
    // 此前营业执照/法人身份证扫描件可一键删除，且「法定代表人身份证」不在维护端词表、删后永不可补
    // 2026-12-10 企业信用步必传材料同款保护（信用中国截图/纳税证明/社保缴纳证明）
    if (['营业执照', '法定代表人身份证', '信用中国截图', '纳税证明', '社保缴纳证明'].includes(qualification.type)) {
      throw new BadRequestException({
        error: `「${qualification.type}」为入驻必传材料，不可删除；如需更新请上传新件后联系管理员替换`,
        code: 'REQUIRED_QUAL_PROTECTED',
      });
    }
    return this.prisma.supplierQualification.delete({ where: { id: qualificationId } });
  }

  // Change Requests

  async listChangeRecords(supplierId: string) {
    const rows = await this.prisma.supplierChangeRecord.findMany({
      where: { supplierId },
      orderBy: { createdAt: 'desc' },
    });
    // 本人自视明文（PII 值密封落库，展示时拆封；等保+密评）；字段名归一（2026-10-29）：
    // 存量/异构客户端把英文键当 label 落库直达 :3004 变更记录页——读出统一走词表
    return rows.map(r => ({
      ...r,
      fieldLabel: supplierChangeFieldLabel(r.fieldName, r.fieldLabel),
      oldValue: openChangeValue(r.fieldName, r.oldValue),
      newValue: openChangeValue(r.fieldName, r.newValue),
    }));
  }

  async createChangeRequest(supplierId: string, userId: string, dto: CreateChangeRequestDto) {
    const supplier = await this.prisma.supplier.findUnique({ where: { id: supplierId } });
    if (!supplier) throw new BadRequestException({ error: '供应商不存在', code: 'NOT_FOUND' });
    if (supplier.userId !== userId) throw new ForbiddenException({ error: '无权操作', code: 'FORBIDDEN' });
    if (supplier.status !== 'APPROVED') throw new BadRequestException({ error: '只有已入库供应商可以提交变更', code: 'INVALID_STATUS' });
    // B3-2：临时供应商 status=APPROVED，但其资料补全走转正审批链
    if (supplier.isTemporary) throw new BadRequestException({ error: '临时供应商请通过工作台「转为正式供应商」提交并完善资料', code: 'TEMPORARY_USE_CONVERT' });

    // 字段白名单校验
    if (!isSupplierChangeAllowedField(dto.fieldName)) {
      throw new BadRequestException({ error: '该字段不允许通过变更申请修改', code: 'FIELD_NOT_ALLOWED' });
    }

    // 社保参保人数（2026-12-10 企业信用步）：提交时点校验正整数——非法值当场拒收，
    // 不落一条注定审批失败的悬死记录（审批时点另有同款校验，不信任提交时点）
    if (dto.fieldName === 'socialInsuranceHeadcount' && parseHeadcountChangeValue(dto.newValue) === null) {
      throw new BadRequestException({ error: '社保参保人数须为正整数', code: 'INVALID_HEADCOUNT' });
    }

    // 同字段已有待审变更时拒绝（2026-12-10 用户裁定「拦下重复提交」）：与 :3005 直连路由同一把尺——
    // 此前只有那条路由有这道闸，门户这条漏了，可以反复提交同一字段、审批列表出现两套一样的记录
    await assertNoPendingChange(this.prisma, supplierId, dto.fieldName);

    // 业绩变更口径（2026-12-10 用户裁定「新增按注册口径，存量不强制」）：提交时点按接口侧的尺校验，
    // 此前只靠页面把关，直接调接口仍能提交简略的新增业绩；审批时点用原值快照再校一遍
    if (dto.fieldName === 'performances') {
      assertPerformanceChangeAcceptable(parsePerformanceChangeRows(dto.newValue), await loadExistingPerformances(this.prisma, supplierId));
    }

    // 企业简介（2026-12-14 全链同尺）：新值提交即卡 trim 后 ≥50/≤1000——变更不能把简介改短到下限以下或清空
    if (dto.fieldName === 'companyProfile') assertCompanyProfileAcceptable(dto.newValue);

    // 统一社会信用代码四闸（2026-11-10 放开变更）：格式/同值/全库查重/登录名占用——
    // username=信用代码为注册三处强制口径，新代码被占用若拖到审批时才发现则记录悬死
    if (dto.fieldName === 'creditCode') {
      await assertCreditCodeChangeable(this.prisma, supplier, dto.newValue);
    }

    // 聚合字段（关系表/数组列）取不到列值——改取当前行快照作原值（2026-12-02，见 util 注释）
    const oldValue = await captureChangeOldValue(this.prisma, supplierId, dto.fieldName, supplier[dto.fieldName as keyof typeof supplier]);
    const created = await this.prisma.supplierChangeRecord.create({
      data: {
        supplierId,
        fieldName: dto.fieldName,
        // 字段中文名服务端归一（2026-10-29）：不信任客户端透传——词表命中恒中文
        fieldLabel: supplierChangeFieldLabel(dto.fieldName, dto.fieldLabel),
        oldValue, // PII 字段列值本身已密封（与 newValue 同态落库）
        newValue: sealChangeValue(dto.fieldName, dto.newValue) as string,
        reason: dto.reason,
        status: 'PENDING',
      },
    });
    // 提交通知（2026-10-22，对齐密码重置 notifyResetReviewers 口径）：此前资料变更提交后
    // 零通知，审批人只能靠角标被动发现。收件人=归属公司 staff+leader（无归属→admin 兜底）；
    // PII 字段值不进通知（仅字段名+理由）；走 NotificationService 含 WS 实时推送；失败不阻断。
    try { await this.notifyChangeReviewers(supplier, dto); } catch { /* 不阻断 */ }
    return created;
  }

  /** 资料变更提交通知：归属公司 staff+leader（无归属公司→admin 全体兜底），深链直达信息更新审批 */
  private async notifyChangeReviewers(
    supplier: { id: string; name: string; companyId: string | null },
    dto: { fieldName: string; fieldLabel?: string; reason?: string },
  ): Promise<void> {
    let recipientIds: string[] = [];
    if (supplier.companyId) {
      const approvers = await this.prisma.user.findMany({
        where: { role: { in: ['staff', 'leader'] }, isActive: true, companyId: supplier.companyId },
        select: { id: true },
      });
      recipientIds = approvers.map((u) => u.id);
    }
    if (recipientIds.length === 0) {
      const admins = await this.prisma.user.findMany({ where: { role: 'admin', isActive: true }, select: { id: true } });
      recipientIds = admins.map((u) => u.id);
    }
    const field = supplierChangeFieldLabel(dto.fieldName, dto.fieldLabel);
    const payload = {
      type: 'SUPPLIER_CHANGE_PENDING',
      title: '供应商资料变更待审批',
      content: `「${supplier.name}」提交资料变更申请（字段：${field}${dto.reason?.trim() ? `；理由：${dto.reason.trim()}` : ''}），请前往供应商审批中心·信息更新审批处理。`,
      // 直达该供应商详情页并展开信息更新审批（2026-11-03：点通知落在对应事实页）
      link: `/supplier/${supplier.id}?tab=changes`,
    };
    await Promise.allSettled(
      recipientIds.map((userId) =>
        this.notifications
          ? this.notifications.create({ userId, ...payload })
          : this.prisma.notification.create({ data: { userId, ...payload } }),
      ),
    );
  }

  // Evaluations

  async listMyEvaluations(supplierId: string) {
    return this.prisma.supplierEvaluation.findMany({
      where: { supplierId },
      orderBy: { createdAt: 'desc' },
      include: {
        evaluator: { select: { id: true, displayName: true } },
      },
    });
  }

  async getEvaluationStats(supplierId: string) {
    const evaluations = await this.prisma.supplierEvaluation.findMany({
      where: { supplierId },
      select: { finalGrade: true },
    });

    const total = evaluations.length;
    const levelCounts = {
      A: evaluations.filter(e => e.finalGrade === 'A').length,
      B: evaluations.filter(e => e.finalGrade === 'B').length,
      C: evaluations.filter(e => e.finalGrade === 'C').length,
      D: evaluations.filter(e => e.finalGrade === 'D').length,
      E: evaluations.filter(e => e.finalGrade === 'E').length,
    };
    const excellentRatio = total > 0
      ? Math.round(((levelCounts['A'] + levelCounts['B']) / total) * 1000) / 10
      : 0;

    return { total, excellentRatio, levelCounts };
  }

  // Bid Projects (投标机会 — supplier-facing)

  /** 用源项目管理的业务编号（TP-xxx / ZJ-xxx）覆盖 BidProject 内部编号（BID-时间戳），
   *  与 :3005/:3007 的 resolveDisplayCodes 行为一致。仅用于返回展示。 */
  private async resolveDisplayCode<T extends { projectManagementItemId?: string | null; projectCode?: string }>(
    project: T,
  ): Promise<T> {
    if (!project.projectManagementItemId) return project;
    const pm = await this.prisma.projectManagementItem.findUnique({
      where: { id: project.projectManagementItemId },
      select: { projectCode: true },
    });
    if (!pm) return project;
    // 「采购文件获取时间」PMI 兜底已删（2026-11-20 用户裁定字段退役）——供应商端
    // 获取窗口唯一来源 = BidProject.downloadDeadline（采购公告发布链按公示期限写入）
    const out: Record<string, unknown> = { ...project, projectCode: pm.projectCode ?? project.projectCode };
    return out as T;
  }

  /** 公告 relatedProjectCode 的候选编号集合：业务编号（PMI.projectCode，公告实际存储值）∪ 内部编号（历史数据兜底）。
   *  公告查找必须同时尝试两者——公告存业务编号（ZJ-xxx），BidProject.projectCode 是内部 BID-时间戳，
   *  仅用内部编号查找会恒空（导致详情页"暂无公告正文"、招标文件查不到）。 */
  private async resolveAnnouncementCodes(project: { projectManagementItemId?: string | null; projectCode: string }): Promise<string[]> {
    const codes = new Set<string>([project.projectCode]);
    if (project.projectManagementItemId) {
      const pm = await this.prisma.projectManagementItem.findUnique({
        where: { id: project.projectManagementItemId },
        select: { projectCode: true },
      });
      if (pm?.projectCode) codes.add(pm.projectCode);
    }
    return [...codes];
  }

  /** BidProject 与 PMI 的编码可能重复，relatedProjectCode 可能关联到其他项目的公告。
   *  以发布时写入的 metadata.projectCode 核对 PMI 业务编码；不符时按该编码精确重查。 */


  // 2026-12-11 资格条款流转 public：qualification-clause.service 复用
  async resolveOwnAnnouncement<T extends { id: string; metadata?: unknown }>(
    project: { projectManagementItemId?: string | null; projectCode: string },
    select: Prisma.AnnouncementSelect,
  ): Promise<T | null> {
    const codes = await this.resolveAnnouncementCodes(project);
    // SUP-P1-05（2026-09-29）→ 2026-10-20 用户裁定修订：OFFLINE/HIDDEN/DRAFT/ARCHIVED 仍完全不出
    // （status: PUBLISHED 硬过滤）；「公示期满」不再对项目机会读端生效——公示期满仅在公开
    // 渠道下线，供应商「项目机会」必须持续显示公告原文与采购文件（实录：DMGY-XB-2026100901
    // 公示期 3 天默认值短于投标窗口，截标前详情页采购文件「暂无」）。
    const visibilityWhere = (extra?: Prisma.AnnouncementWhereInput): Prisma.AnnouncementWhereInput => ({
      ...extra,
      type: 'BID_NOTICE',
      status: 'PUBLISHED',
    });
    // 探测列随查询携带（调用方 select 之外加 publicityEnd，返回前剥除）
    const enrichedSelect = { ...select, publicityEnd: true } as Prisma.AnnouncementSelect;
    const strip = (a: Record<string, unknown> | null): T | null => {
      if (!a) return null;
      const { publicityEnd: _pe, ...rest } = a;
      return rest as T;
    };
    let announcement = strip(await this.prisma.announcement.findFirst({
      where: visibilityWhere({ relatedProjectCode: { in: codes } }),
      orderBy: { createdAt: 'desc' },
      select: enrichedSelect,
    }));
    if (announcement && project.projectManagementItemId) {
      const pm = await this.prisma.projectManagementItem.findUnique({
        where: { id: project.projectManagementItemId },
        select: { projectCode: true },
      });
      const metaPc = (announcement.metadata as Record<string, unknown> | null | undefined)?.projectCode;
      if (pm?.projectCode && metaPc && metaPc !== pm.projectCode) {
        announcement = strip(await this.prisma.announcement.findFirst({
          where: visibilityWhere({ metadata: { path: ['projectCode'], equals: pm.projectCode } }),
          select: enrichedSelect,
        }));
      }
    }
    return announcement;
  }

  // 仅返回项目公开字段 + 投标方数量。绝不暴露其他投标方身份、开标记录、
  // 专家名单与评分等评审内部信息（这些是 BidController 受角色保护的原因）。
  // 仅返回截止时间未到的项目；公告项目=accessScope OPEN，受邀项目=INVITED/DESIGNATED。
  async listBidProjects(
    page = 1,
    pageSize = 20,
    filters: { search?: string; scope?: string } = {},
    supplierId?: string,
  ) {
    const skip = (page - 1) * pageSize;
    const now = new Date();
    const kw = filters.search?.trim();

    // D5（CTS-EBS01 A-215）展示层闸门：黑名单主体不展示投标机会列表。
    // 仅做可见性过滤——投递等执行链端点的资格闸门不在本期范围（收窄路线图约定）。
    if (supplierId) {
      const self = await this.prisma.supplier.findUnique({ where: { id: supplierId }, select: { status: true } });
      if (self?.status === 'BLACKLIST') {
        return { total: 0, page, pageSize, items: [], scopeCounts: { open: 0, invited: 0 }, blacklisted: true };
      }
    }

    // 公司隔离（2026-10-20 用户裁定）：项目机会只对归属该公司（APPROVED SupplierCompanyLink）
    // 的供应商开放——「全部可见」公告也不跨公司（与 :3004 公告中心 supplierList 同口径）；
    // 受邀分支同闸：不允许跨公司邀请（inviteSuppliers/谈判配置已加写闸），存量越界邀请亦不可见。
    // 注册时公司归属必填，但 PENDING 未批的供应商 companyIds 为空 → 公开/受邀分支皆空，仅剩平台级。
    let companyIds: string[] | null = null;
    if (supplierId) {
      const links = await this.prisma.supplierCompanyLink.findMany({
        where: { supplierId, status: 'APPROVED' },
        select: { companyId: true },
      });
      companyIds = links.map(l => l.companyId);
    }
    const inMyCompanies = companyIds ? { companyId: { in: companyIds } } : {};

    const baseWhere: any = {
      isExtractionOnly: false, // 排除自定义抽取的影子项目（不进供应商投标机会列表）
      stage: { not: 'ARCHIVED' }, // 不展示已归档项目
    };

    // 可见性模型见文件顶部 INVITATION_SCOPED_METHODS 注释（三分类统一口径）。
    // 受邀后仍须等公告发布的方式（2026-11-12 流程互换后无成员——直接采购已不发
    // 采购公告，门控无公告可等会使受邀者永不可见；保留机制供将来「邀请+公告」方式）
    const NOTICE_GATED_INVITED_METHODS = new Set<string>([]);
    let invitedIds: string[] = [];
    let openIds: string[] = [];
    // 公告桥接腿命中的项目（无文件行的公告项目）——2026-12-18 稳健口径：scope=OPEN 筛选
    // 与可见性同构（scopeCounts 的 open 计数本就含这条腿），筛选不得反把公告项目筛没
    const bridgeIds: string[] = [];
    // 本人名册全集（BidSupplier 行，未按方式过滤）——谈判摘要富化闸用（136u）：与详情页
    // member 同口径，名册外不挂 negotiation（下载端点按名册拦，挂了必然 403）
    const rosterSet = new Set<string>();
    if (supplierId) {
      // 公开可见性 = BidDocument(OPEN) ∪ 已发布采购公告（relatedProjectCode 解析）。
      // relatedProjectCode 存的是业务编号（PMI.projectCode，如 ZJ-xxx/TP-xxx），
      // 须经 ProjectManagementItem 桥接回 BidProject（BidProject.projectCode 是内部 BID-时间戳）。
      const [invited, openDocs, openNotices] = await Promise.all([
        this.prisma.bidSupplier.findMany({ where: { supplierId }, select: { projectId: true } }),
        this.prisma.bidDocument.findMany({ where: { accessScope: 'OPEN', bidProjectId: { not: null } }, select: { bidProjectId: true } }),
        this.prisma.announcement.findMany({
          where: { type: 'BID_NOTICE', status: 'PUBLISHED', relatedProjectCode: { not: null } },
          select: { relatedProjectCode: true },
        }),
      ]);
      const rawInvitedIds = invited.map(i => i.projectId);
      rawInvitedIds.forEach(id => rosterSet.add(id));
      openIds = openDocs.map(d => d.bidProjectId!).filter(Boolean);
      const noticeCodes = [...new Set(openNotices.map(n => n.relatedProjectCode!).filter(Boolean))];

      // 受邀项目：区分直接采购（须公告发布）与其他（确认参加即显示）
      if (rawInvitedIds.length > 0) {
        const invitedProjects = await this.prisma.bidProject.findMany({
          where: { id: { in: rawInvitedIds }, ...inMyCompanies },
          select: { id: true, procurementMethod: true, projectManagementItemId: true, projectCode: true },
        });
        const pmis = invitedProjects.some(p => p.projectManagementItemId)
          ? await this.prisma.projectManagementItem.findMany({
              where: { id: { in: invitedProjects.map(p => p.projectManagementItemId).filter((x): x is string => !!x) } },
              select: { id: true, projectCode: true },
            })
          : [];
        const pmCodeMap = new Map(pmis.map(pm => [pm.id, pm.projectCode]));
        const publishedCodeSet = new Set(noticeCodes);
        invitedIds = invitedProjects
          .filter(p => {
            if (!INVITATION_SCOPED_METHODS.has(p.procurementMethod)) return false; // 公告公开型：不经邀请可见
            if (!NOTICE_GATED_INVITED_METHODS.has(p.procurementMethod)) return true; // 邀请型：确认参加即显示
            // 直接采购：业务编号（PMI.projectCode）或内部编号命中已发布公告 → 视为公告已发布
            const bizCode = p.projectManagementItemId ? pmCodeMap.get(p.projectManagementItemId) : undefined;
            return (!!bizCode && publishedCodeSet.has(bizCode)) || publishedCodeSet.has(p.projectCode);
          })
          .map(p => p.id);
      }

      // 公告已发布 → 公开项目：按业务编号（PMI.projectCode）或内部编号桥接回 BidProject
      if (noticeCodes.length > 0) {
        const pmByCode = await this.prisma.projectManagementItem.findMany({
          where: { projectCode: { in: noticeCodes } },
          select: { id: true },
        });
        const pmIds = pmByCode.map(p => p.id);
        const byCode = await this.prisma.bidProject.findMany({
          where: {
            OR: [
              { projectCode: { in: noticeCodes } },
              { projectManagementItemId: { in: pmIds } },
            ],
          },
          select: { id: true },
        });
        openIds = [...new Set([...openIds, ...byCode.map(p => p.id)])];
        bridgeIds.push(...byCode.map(p => p.id));
      }

      // 公开分支只承载公告公开型方式：邀请域（邀请招标/直接采购）不得经 OPEN 文档
      // 或公告桥接对全体供应商开放（2026-11-12 流程互换后邀请招标入列；谈判采购
      // 改发公告即在此分支对全体开放）。
      if (openIds.length > 0) {
        // 公司隔离收口：公告桥接腿与 OPEN 文档腿在此统一按归属公司过滤（单收口点）
        const scoped = await this.prisma.bidProject.findMany({
          where: { id: { in: openIds }, ...inMyCompanies },
          select: { id: true, procurementMethod: true },
        });
        openIds = scoped
          .filter(p => !INVITATION_SCOPED_METHODS.has(p.procurementMethod))
          .map(p => p.id);
      }
    }

    // scope 过滤：公告项目=OPEN，受邀项目=INVITED|DESIGNATED
    let scopeIds: string[] | undefined;
    if (filters.scope) {
      const scopeValues = filters.scope === 'OPEN'
        ? ['OPEN']
        : ['INVITED', 'DESIGNATED'];
      const docs = await this.prisma.bidDocument.findMany({
        where: { accessScope: { in: scopeValues }, bidProjectId: { not: null } },
        select: { bidProjectId: true },
      });
      scopeIds = docs.map(d => d.bidProjectId!).filter(Boolean);
      // 2026-12-18 稳健口径：公开筛选并入公告桥接腿（与可见性/open 计数同构）——
      // 公告已发布但文件行缺失/断链的项目不因「公开」筛选消失
      if (filters.scope === 'OPEN') scopeIds = [...new Set([...scopeIds, ...bridgeIds])];
      if (scopeIds.length === 0) {
        return { total: 0, page, pageSize, items: [], scopeCounts: { open: 0, invited: 0 } };
      }
    }

    // 组装 OR 可见性分支：受邀 + 公开，再与 scope/keyword AND。
    // 两分支均限定 DOWNLOAD/SUBMIT——「可投标项目」只列投递期项目，
    // OPENING 及之后经「投标进展」/开标大厅跟进（此前受邀分支把 EVALUATING 项目也列为可投标）。
    const orBranches: any[] = [];
    if (supplierId) {
      if (invitedIds.length > 0) {
        const ids = scopeIds ? invitedIds.filter(id => scopeIds.includes(id)) : invitedIds;
        // B4-1（2026-09-30）：受邀分支补 deadline 闸——公开分支有 `deadline gt` 而受邀没有，
        // 受邀项目截标后（阶段未流转）继续以「项目机会」形态出现：倒计时显示「已截止」、
        // 详情「不可投标」，与本列表「只含未截标项目」的自我口径矛盾
        if (ids.length > 0) orBranches.push({ id: { in: ids }, deadline: { gt: now }, stage: { in: ['DOWNLOAD', 'SUBMIT'] } });
      }
      if (openIds.length > 0) {
        const ids = scopeIds ? openIds.filter(id => scopeIds.includes(id)) : openIds;
        if (ids.length > 0) orBranches.push({ id: { in: ids }, deadline: { gt: now }, stage: { in: ['DOWNLOAD', 'SUBMIT'] } });
      }
    } else {
      // 无供应商上下文（防御）：沿用原"全部活跃项目"语义
      if (scopeIds) baseWhere.id = { in: scopeIds };
      baseWhere.deadline = { gt: now };
    }
    if (supplierId) {
      if (orBranches.length === 0) {
        return { total: 0, page, pageSize, items: [], scopeCounts: { open: 0, invited: 0 } };
      }
      baseWhere.OR = orBranches;
    }

    // 关键词搜索（AND）
    if (kw) {
      baseWhere.AND = baseWhere.AND || [];
      baseWhere.AND.push({
        OR: [
          { name: { contains: kw, mode: 'insensitive' } as any },
          { projectCode: { contains: kw, mode: 'insensitive' } as any },
        ],
      });
    }

    const where = baseWhere;

    const [total, items] = await Promise.all([
      this.prisma.bidProject.count({ where }),
      this.prisma.bidProject.findMany({
        where,
        skip,
        take: pageSize,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          projectCode: true,
          projectManagementItemId: true,
          name: true,
          procurementMethod: true,
          openTime: true,
          deadline: true,
          downloadDeadline: true,
          stage: true,
          riskNote: true,
          createdAt: true,
          _count: { select: { suppliers: true } },
        },
      }),
    ]);

    // 富化 accessScope（来自 BidDocument）供前端分类
    const projectIds = items.map(i => i.id);
    const [bidDocs, mySubmissions, myIntents, announcedIds] = projectIds.length > 0
      ? await Promise.all([
          this.prisma.bidDocument.findMany({
            where: { bidProjectId: { in: projectIds } },
            select: { bidProjectId: true, accessScope: true },
          }),
          supplierId
            ? this.prisma.supplierBidSubmission.findMany({
                where: { supplierId, projectId: { in: projectIds } },
                select: { projectId: true, status: true },
              })
            : Promise.resolve([]),
          supplierId
            ? this.prisma.supplierBidIntent.findMany({
                where: { supplierId, projectId: { in: projectIds } },
                select: { projectId: true, confirmedAt: true },
              })
            : Promise.resolve([]),
          // 公告腿（2026-12-18 稳健口径）：与可见性公告桥接同构，详见 resolveAnnouncedProjectIds
          this.resolveAnnouncedProjectIds(items as { id: string; projectCode: string; projectManagementItemId: string | null }[]),
        ])
      : [[], [], [], new Set<string>()];
    const scopeMap: Record<string, string> = {};
    for (const d of bidDocs) {
      if (d.bidProjectId) scopeMap[d.bidProjectId] = d.accessScope;
    }
    const submissionStatusMap = new Map<string, string>(
      mySubmissions.map((submission) => [submission.projectId, submission.status] as const),
    );
    const intentMap = new Map(myIntents.map((i) => [i.projectId, i.confirmedAt] as const));
    const enrichedItems = items.map(i => ({
      ...i,
      accessScope: scopeMap[i.id] || 'OPEN',
      mySubmissionStatus: submissionStatusMap.get(i.id) ?? null,
      // 意向三态（2026-11-12 履约闭环；2026-12-18 稳健口径）：适用 = OPEN 文件行 ∪ 已发布公告腿
      // （与可见性同构）——编辑面删除/更换采购文件不再踢掉唯一一条腿；指定范围（INVITED/DESIGNATED，
      // scopeMap 有键且非 OPEN）与无公告无文件的谈判存量项目仍为 false；确认端点闸门
      // （isIntentApplicable）同尺，不会「显示按钮、点击却 400」。不返家数（口径裁定）。
      intentApplicable: scopeMap[i.id] === 'OPEN'
        || (scopeMap[i.id] === undefined && announcedIds instanceof Set && announcedIds.has(i.id)),
      myIntent: intentMap.has(i.id),
      // 可确认 / 可取消 / 取消截止（2026-12-09）：与两个写端点的闸门同源
      ...this.intentStateOf(i, intentMap.get(i.id) ?? null, submissionStatusMap.get(i.id) === 'submitted'),
    }));

    // 富化谈判配置（来自 Redis）：采购文件获取窗口、开标时间、下载模式、文件数。
    // 136u：与详情页同口径只挂名册内——列表行的「下载采购文件」按钮同样直调名册闸下载
    // 端点（bids/page.tsx），名册外（公开分支同公司可见，如存量谈判项目公告化后）挂了必然
    // 403；顺带只对名册内项目查 Redis。无 supplierId（防御分支）名册恒空 → 全不挂。
    const negoProjectIds = projectIds.filter(pid => rosterSet.has(pid));
    const negoConfigs = await this.fetchNegotiationConfigs(negoProjectIds);
    const finalItems = await Promise.all(enrichedItems.map(async i => ({
      ...await this.resolveDisplayCode(i),
      negotiation: rosterSet.has(i.id) ? (negoConfigs[i.id] || null) : null,
    })));

    // 按 scope 分组计数（2026-10-20 公司隔离改造）：open=本公司公开分支（公告桥接∪OPEN 文档，
    // 已过采购方式闸与公司闸）、invited=本人受邀（已过公司闸）——直接数 openIds/invitedIds
    // （deadline > now，与列表芯片语义一致），替换旧「全局所有项目按 BidDocument 归因」
    // （隔离下全局数会大于供应商实际可见面，芯片虚高误导点击）。
    let openCount = 0, invitedCount = 0;
    if (companyIds) {
      const [openCnt, invitedCnt] = await Promise.all([
        openIds.length > 0
          ? this.prisma.bidProject.count({ where: { id: { in: openIds }, deadline: { gt: now } } })
          : Promise.resolve(0),
        invitedIds.length > 0
          ? this.prisma.bidProject.count({ where: { id: { in: invitedIds }, deadline: { gt: now } } })
          : Promise.resolve(0),
      ]);
      openCount = openCnt;
      invitedCount = invitedCnt;
    } else {
      // 无供应商上下文（防御）：沿用旧全局口径
      const allProjectIds = (
        await this.prisma.bidProject.findMany({
          where: { deadline: { gt: now }, isExtractionOnly: false },
          select: { id: true },
        })
      ).map(p => p.id);
      const allBidDocs = allProjectIds.length > 0
        ? await this.prisma.bidDocument.findMany({
            where: { bidProjectId: { in: allProjectIds } },
            select: { bidProjectId: true, accessScope: true },
          })
        : [];
      const scopeByProject: Record<string, string> = {};
      for (const d of allBidDocs) {
        if (d.bidProjectId) scopeByProject[d.bidProjectId] = d.accessScope;
      }
      for (const pid of allProjectIds) {
        const sc = scopeByProject[pid] || 'OPEN';
        if (sc === 'OPEN') openCount++;
        else invitedCount++;
      }
    }
    const scopeCounts = { open: openCount, invited: invitedCount };

    return { total, page, pageSize, items: finalItems, scopeCounts };
  }

  /** 项目概览：直接读预生成缓存（采购端下发谈判配置时已 AI 融合并缓存），无实时 LLM 调用 */
  async getBidProjectOverview(projectId: string, supplierId?: string) {
    // 公司隔离读闸（2026-10-21）：先过闸再看缓存——防按 id 直连读他司项目概览（缓存命中路径同样收敛）
    const gate = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { id: true, companyId: true } });
    if (!gate) throw new NotFoundException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (supplierId) await this.assertProjectVisibleToSupplier(gate, supplierId);
    const cached = await this.redis.get(`negotiation-overview:${projectId}`).catch(() => null);
    if (cached) {
      try { return JSON.parse(cached); } catch { /* fall through */ }
    }
    // 无缓存（未下发谈判配置）：回退基础信息
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: {
        id: true, name: true, procurementMethod: true, scope: true, riskNote: true,
        projectCode: true, projectManagementItemId: true,
      },
    });
    if (!project) throw new NotFoundException({ error: '项目不存在', code: 'NOT_FOUND' });

    // 概览首选公告 AI 摘要：供应商门户「项目概览」应复用信息门户
    // 已生成的归纳型摘要，而不是再拼一段「招标范围/风险提示」的基础文本。撞号安全解析
    // 所属采购公告，命中即取 aiSummary；无摘要再回退基础拼接。
    const ownAnnouncement = await this.resolveOwnAnnouncement<{ id: string; aiSummary: string | null }>(
      project,
      { aiSummary: true },
    );
    if (ownAnnouncement?.aiSummary?.trim()) {
      return {
        overview: ownAnnouncement.aiSummary.trim(),
        notification: null,
        acquireStartTime: null,
        acquireEndTime: null,
        bidOpeningTime: null,
        downloadMode: null,
      };
    }

    // 概览清洗：①风险注解剥离发布联动的运维标记（「（来自公告自动创建）」「PMI ZJ-xxx」
    // 不对供应商展示，清洗后为空则整段省略）；②scope 自带句号与模板句号叠加出现「。。」，统一去尾再拼
    const cleanRiskNote = (project.riskNote || '')
      .replace(/（来自公告自动创建）/g, '')
      .replace(/PMI\s+[A-Z]{2}-\d+/gi, '')
      .replace(/^[；;、\s]+|[；;，。\s]+$/g, '')
      .trim();
    const scopeText = (project.scope || '').replace(/[。\s]+$/, '');
    return {
      overview: `${project.name}（${project.procurementMethod}）。招标范围：${scopeText || '详见采购文件'}。${cleanRiskNote ? `风险提示：${cleanRiskNote}。` : ''}`,
      notification: null,
      acquireStartTime: null,
      acquireEndTime: null,
      bidOpeningTime: null,
      downloadMode: null,
    };
  }

  /** 谈判采购文件下载：校验受邀 + 获取窗口内，解析 refFileKeys/attachFileIds 为 FileAsset 列表 */
  /** 谈判配置访问闸（受邀 + 配置存在 + 获取窗口内）——文件清单与逐文件下载共用 */
  private async assertNegotiationAccess(projectId: string, supplierId: string) {
    // 校验供应商被邀请
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
      select: { id: true, name: true },
    });
    if (!supplier) throw new BadRequestException({ error: '供应商信息不存在', code: 'SUPPLIER_NOT_FOUND' });
    // 136x：名册判定改按 supplierId（与详情页 member 同键）——BidSupplier 行内 supplierName 是
    // 快照，供应商改名后按 [projectId, 新名] 唯一键查旧行会 miss（403 误拦）；改名审批已同步
    // 快照（approveChange name 分支 updateMany），此处按 id 判对历史残行也稳。
    const roster = await this.prisma.bidSupplier.findFirst({
      where: { projectId, supplierId: supplier.id },
      select: { id: true },
    }).catch(() => null);
    if (!roster) throw new ForbiddenException({ error: '您未被邀请参与该项目', code: 'NOT_INVITED' });

    // 读 Redis 配置
    const raw = await this.redis.get(`negotiation-config:${projectId}`);
    if (!raw) throw new NotFoundException({ error: '该项目暂无谈判配置', code: 'NO_CONFIG' });
    const cfg = JSON.parse(raw);

    // 获取窗口校验
    const now = Date.now();
    const start = new Date(cfg.acquireStartTime).getTime();
    const end = new Date(cfg.acquireEndTime).getTime();
    if (!isNaN(start) && now < start) {
      throw new BadRequestException({ error: '采购文件获取尚未开始', code: 'ACQUIRE_NOT_STARTED' });
    }
    if (!isNaN(end) && now > end) {
      throw new BadRequestException({ error: '采购文件获取时间已截止', code: 'ACQUIRE_ENDED' });
    }
    return cfg;
  }

  async getNegotiationFiles(projectId: string, supplierId: string) {
    const cfg = await this.assertNegotiationAccess(projectId, supplierId);

    // 解析文件——refFileKeys 双存储空间（2026-10-19 修复）：主轨=PMI 阶段附件
    // （Attachment.objectKey，:3005「引用采购文件」即此体系）经门户专用端点流式下载（旧实现按
    // FileAsset.key 查恒空→谈判项目文件不可见）；兼容=历史 FileAsset.key，attachFileIds 走
    // FileAsset.id。2026-11-05 下载治理：FileAsset 类也统一走门户专用端点（裸 /api/upload/files/:id
    // 无法过密码闸）——两类文件同受「受邀+窗口+密码」三闸约束。
    const keys: string[] = cfg.refFileKeys || [];
    const ids: string[] = cfg.attachFileIds || [];
    const [attachments, byKey, byId] = await Promise.all([
      keys.length > 0
        ? this.prisma.attachment.findMany({ where: { objectKey: { in: keys } }, select: { id: true, fileName: true, fileSize: true, mimeType: true } })
        : Promise.resolve([]),
      keys.length > 0
        ? this.prisma.fileAsset.findMany({ where: { key: { in: keys } }, select: { id: true, originalName: true, size: true, mimeType: true } })
        : Promise.resolve([]),
      ids.length > 0
        ? this.prisma.fileAsset.findMany({ where: { id: { in: ids } }, select: { id: true, originalName: true, size: true, mimeType: true } })
        : Promise.resolve([]),
    ]);
    const files = [
      ...attachments.map(f => ({
        id: f.id, name: f.fileName, size: f.fileSize, mimeType: f.mimeType,
        url: `/api/supplier-portal/bid-projects/${projectId}/negotiation-files/${f.id}/download`,
      })),
      ...[...byKey, ...byId]
        .filter((f, i, arr) => arr.findIndex(x => x.id === f.id) === i)
        .map(f => ({ id: f.id, name: f.originalName, size: f.size, mimeType: f.mimeType, url: `/api/supplier-portal/bid-projects/${projectId}/negotiation-files/${f.id}/download` })),
    ];

    return {
      // 密码永不回传供应商端（2026-11-05 治理：原实现把 downloadPassword 明文下发，
      // :3004 直接 toast 展示——闸门形同虚设）。供应商端只知道模式，密码在下载端点校验。
      // 旧配置 'paid'（付费暂不支持前下发）与「encrypted 但缺密码」的坏配置（旧 DTO 允许，
      // 下载端会恒 403 卡死）一并归一 free——与公告链路「有密码才设闸」同语义。
      downloadMode: cfg.downloadMode === 'encrypted' && cfg.downloadPassword ? 'encrypted' : 'free',
      acquireStartTime: cfg.acquireStartTime || null,
      acquireEndTime: cfg.acquireEndTime || null,
      bidOpeningTime: cfg.bidOpeningTime || null,
      files,
    };
  }

  /**
   * 谈判采购文件逐个下载。闸门与清单端点同源（assertNegotiationAccess：受邀 + 获取窗口）
   * + 解密下载密码闸（2026-11-05）+ 清单归属闸（防跨项目文件越权）。
   * 主轨 = PMI 阶段附件（本地 uploads/ 磁盘流）；兼容轨 = FileAsset（MinIO，sealed 按
   * /upload streamFile 同口径解封——与专家端 downloadNegotiationFile 同款）。
   */
  async downloadNegotiationFile(
    projectId: string,
    fileId: string,
    supplierId: string,
    res: { setHeader(k: string, v: string): void; end(body?: Buffer): void },
    password?: string,
  ) {
    const cfg = await this.assertNegotiationAccess(projectId, supplierId);

    // 解密下载密码闸：encrypted 且配置了密码才设闸（「有密码才生效」与公告链路同语义，
    // 防旧 DTO 下发的 encrypted-无密码坏配置让下载恒 403 卡死）；未传/错传同码不泄露差异
    if (cfg.downloadMode === 'encrypted' && cfg.downloadPassword) {
      if (password !== cfg.downloadPassword) {
        throw new ForbiddenException({ error: '下载密码错误', code: 'WRONG_PASSWORD' });
      }
    }

    const keys: string[] = cfg.refFileKeys || [];
    const ids: string[] = cfg.attachFileIds || [];

    // 主轨：PMI 阶段附件（Attachment.id）——objectKey 须命中引用集
    const attachment = await this.prisma.attachment.findUnique({
      where: { id: fileId },
      select: { fileName: true, objectKey: true, mimeType: true },
    });
    if (attachment) {
      if (!keys.includes(attachment.objectKey)) {
        throw new ForbiddenException({ error: '该文件不在本项目的采购文件清单内', code: 'FILE_NOT_IN_CONFIG' });
      }
      // 双轨（2026-11-20）：本地 miss 回退 MinIO 副本；两轨皆失 404（此前裸 readFile ENOENT → 500）
      const buffer = await readAttachmentBuffer(attachment.objectKey);
      if (!buffer) {
        throw new NotFoundException({
          error: '附件文件缺失（本地与对象存储均未找到）',
          code: 'ATTACHMENT_FILE_MISSING',
        });
      }
      res.setHeader('Content-Type', attachment.mimeType || 'application/octet-stream');
      res.setHeader('Content-Length', String(buffer.length));
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(attachment.fileName)}"`);
      res.end(buffer);
      await this.markNegotiationDownloaded(projectId, supplierId);
      return;
    }

    // 兼容轨：FileAsset（MinIO）——id ∈ attachFileIds 或 key ∈ refFileKeys。
    // 注意：全量 buffer 读入（与专家端 downloadNegotiationFile / 公告 downloadForSupplier
    // 同款既有模式）——上传上限已提到 500MB（8d3b77bc），超大附件下载的流式化为全局待办。
    const asset = await this.prisma.fileAsset.findUnique({
      where: { id: fileId },
      select: { key: true, sealedPath: true, sealedKey: true, clientEncrypted: true, originalName: true, mimeType: true },
    });
    if (asset) {
      if (!ids.includes(fileId) && !keys.includes(asset.key)) {
        throw new ForbiddenException({ error: '该文件不在本项目的采购文件清单内', code: 'FILE_NOT_IN_CONFIG' });
      }
      let buffer = await streamToBuffer(await minioClient.getObject(MINIO_BUCKET, asset.sealedPath || asset.key));
      if (asset.sealedKey && !asset.clientEncrypted) {
        const rawKey = isWrappedKey(asset.sealedKey)
          ? unwrapKey(asset.sealedKey, process.env.KMS_SECRET!)
          : asset.sealedKey;
        buffer = decryptBuffer(buffer, rawKey);
      }
      res.setHeader('Content-Type', asset.mimeType || 'application/octet-stream');
      res.setHeader('Content-Length', String(buffer.length));
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(asset.originalName)}"`);
      res.end(buffer);
      await this.markNegotiationDownloaded(projectId, supplierId);
      return;
    }

    throw new NotFoundException({ error: '谈判采购文件不存在', code: 'NOT_FOUND' });
  }

  /** 下载留痕（2026-11-12）：谈判轨此前零记录——回写名册下载状态/时间，
   * 公告「投标情况」/开标确认面板的下载列对谈判项目不再失真。
   * 留痕时点=下载成功（仅在两条交付轨 res.end 送出后调用）——密码闸/清单闸/
   * 读文件失败等出口不写；整体吞错，留痕失败不波及已完成的下载响应
   * （名册行已被 assertNegotiationAccess 校验存在；updateMany 0 行为正常 resolve）。 */
  private async markNegotiationDownloaded(projectId: string, supplierId: string) {
    try {
      const supplier = await this.prisma.supplier.findUnique({ where: { id: supplierId }, select: { name: true } });
      if (!supplier) return;
      await this.prisma.bidSupplier.updateMany({
        where: { projectId, supplierName: supplier.name },
        data: { downloadStatus: '已下载', lastDownloadAt: new Date() },
      });
    } catch {
      // 留痕失败静默（仅记录用途，不影响已送出的文件）
    }
  }

  /** 批量读取项目的谈判配置（Redis），返回 projectId → 配置摘要 映射 */
  private async fetchNegotiationConfigs(projectIds: string[]): Promise<Record<string, any>> {
    const result: Record<string, any> = {};
    if (projectIds.length === 0) return result;
    await Promise.all(projectIds.map(async (pid) => {
      try {
        const raw = await this.redis.get(`negotiation-config:${pid}`);
        if (!raw) return;
        const cfg = JSON.parse(raw);
        result[pid] = {
          acquireStartTime: cfg.acquireStartTime || null,
          acquireEndTime: cfg.acquireEndTime || null,
          bidOpeningTime: cfg.bidOpeningTime || null,
          downloadMode: cfg.downloadMode || 'free',
          fileCount: (cfg.refFileKeys?.length || 0) + (cfg.attachFileIds?.length || 0),
        };
      } catch { /* ignore */ }
    }));
    return result;
  }

  /** 项目是否适用「确认参与意向」（2026-11-12 履约闭环；2026-12-18 稳健口径）：
   *  挂本项目的公开采购文件（accessScope=OPEN）∪ 已发布采购公告（与 listBidProjects 可见性
   *  公告腿同构）——编辑面删除/更换采购文件、发布时未引用文件都不再踢掉按钮；指定范围
   *  （INVITED/DESIGNATED）与无公告无文件的谈判存量项目仍不适用（承诺=邀请回执）。
   *  判定与 listBidProjects 富化同源同口径，防两处漂移。 */
  async isIntentApplicable(projectId: string): Promise<boolean> {
    const doc = await this.prisma.bidDocument.findFirst({
      where: { bidProjectId: projectId },
      select: { accessScope: true },
    });
    if (doc) return doc.accessScope === 'OPEN';
    // 无文件行（编辑面删过/发布未引用）→ 公告腿兜底（2026-12-18）
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { id: true, projectCode: true, projectManagementItemId: true },
    });
    if (!project) return false;
    return (await this.resolveAnnouncedProjectIds([project])).has(projectId);
  }

  /** 「已发布采购公告桥接」判定（2026-12-18 拟参与稳健口径）：与 listBidProjects 可见性公告腿
   *  同构——relatedProjectCode 存业务编号（PMI.projectCode）或直建项目的 BidProject.projectCode，
   *  经 PMI 桥接回项目。列表富化（批量）与 isIntentApplicable（单个）共用，勿再各写一份。 */
  private async resolveAnnouncedProjectIds(
    items: { id: string; projectCode: string; projectManagementItemId: string | null }[],
  ): Promise<Set<string>> {
    const pmIds = items.map(i => i.projectManagementItemId).filter((x): x is string => !!x);
    const pmis = pmIds.length
      ? await this.prisma.projectManagementItem.findMany({
          where: { id: { in: pmIds } },
          select: { id: true, projectCode: true },
        })
      : [];
    const pmCodeOf = new Map(pmis.map(p => [p.id, p.projectCode]));
    const codes = [...new Set([
      ...items.map(i => i.projectCode),
      ...[...pmCodeOf.values()].filter((c): c is string => !!c),
    ])];
    if (codes.length === 0) return new Set();
    const notices = await this.prisma.announcement.findMany({
      where: { type: 'BID_NOTICE', status: 'PUBLISHED', relatedProjectCode: { in: codes } },
      select: { relatedProjectCode: true },
    });
    const announcedCodes = new Set(notices.map(n => n.relatedProjectCode));
    return new Set(items
      .filter(i => announcedCodes.has(i.projectCode)
        || (i.projectManagementItemId != null && announcedCodes.has(pmCodeOf.get(i.projectManagementItemId) ?? '')))
      .map(i => i.id));
  }

  /** 意向可确认窗口派生（列表/详情 intentConfirmable 与确认端点闸门同源） */
  private computeIntentConfirmable(project: { stage: string; deadline: Date | null }, intentExists: boolean): boolean {
    if (intentExists) return false;
    if (!['DOWNLOAD', 'SUBMIT'].includes(project.stage)) return false;
    if (project.deadline && project.deadline.getTime() < Date.now()) return false;
    return true;
  }

  /** 意向不可取消的原因（2026-12-11 起按「开标前 24 小时」口径；列表/详情 intentCancellable 与取消端点闸门同源）：
   *  已开标（DOWNLOAD/SUBMIT 之外）——开标后承诺进入履约计数；距开标不足 24 小时（恰满即不可）。
   *  未排开标（openTime 为空）不卡窗口——2026-12-11 裁定可取消。 */
  private intentCancelBlocker(project: { stage: string; openTime?: Date | null }): { code: string; error: string } | null {
    if (!['DOWNLOAD', 'SUBMIT'].includes(project.stage)) {
      return { code: 'INTENT_CANCEL_STAGE_CLOSED', error: '项目已开标，不能取消参与' };
    }
    if (project.openTime && Date.now() >= project.openTime.getTime() - INTENT_CANCEL_BEFORE_OPENING_MS) {
      return { code: 'INTENT_CANCEL_WINDOW_CLOSED', error: '距开标时间不足 24 小时，不能取消参与' };
    }
    return null;
  }

  /** 意向派生态（2026-11-12 / 2026-12-09 / 2026-12-11）：可确认 / 可取消 / 取消截止时刻——确认与取消两个端点的返回、
   *  列表与详情的读端都取这一份，前端只照着显示、不自己推。已投递（未撤回）标书的不可取消。
   *  取消截止 = 开标时间 − 24 小时（与确认时刻无关）；未排开标 → null（此时可取消）。 */
  private intentStateOf(project: { stage: string; deadline: Date | null; openTime?: Date | null }, confirmedAt: Date | null, hasSubmitted: boolean) {
    return {
      intentConfirmable: this.computeIntentConfirmable(project, confirmedAt !== null),
      intentCancellable: confirmedAt !== null && !hasSubmitted && this.intentCancelBlocker(project) === null,
      intentCancelDeadline: confirmedAt && project.openTime
        ? new Date(project.openTime.getTime() - INTENT_CANCEL_BEFORE_OPENING_MS).toISOString()
        : null,
    };
  }

  /** 履约闸（2026-11-12 用户裁定：确认意向后方可投递）：公开项目投递/存草稿前置校验。
   *  邀请制（定向/谈判）豁免——回执即承诺。意向窗口与投递窗口重合，无死锁。 */
  private async assertBidIntentConfirmed(supplierId: string, projectId: string) {
    if (!(await this.isIntentApplicable(projectId))) return;
    const intent = await this.prisma.supplierBidIntent.findUnique({
      where: { projectId_supplierId: { projectId, supplierId } },
      select: { id: true },
    });
    if (!intent) {
      throw new BadRequestException({ error: '请先确认参与，再投递', code: 'INTENT_REQUIRED' });
    }
  }

  /** 确认参与意向（2026-11-12）：公开项目、幂等（重复确认保留首次时间——履约计数以首次确认为准）。
   *  开标前 24 小时前可取消（2026-12-11，见 cancelBidIntent）；返回里带取消窗口供前端就地改按钮。
   *  公告带资格条件条款时，首次确认须逐条勾选（2026-12-11 资格条款流转），通过后落勾选留痕。 */
  async confirmBidIntent(supplierId: string, projectId: string, ip?: string | null, clauseAcks?: ClauseAckInput[]) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { id: true, companyId: true, stage: true, deadline: true, openTime: true, isExtractionOnly: true },
    });
    if (!project || project.isExtractionOnly) {
      throw new NotFoundException({ error: '项目不存在', code: 'NOT_FOUND' });
    }
    if (!(await this.isIntentApplicable(projectId))) {
      throw new BadRequestException({ error: '该项目为邀请制采购，确认参加请回复采购邀请回执', code: 'INTENT_NOT_APPLICABLE' });
    }
    await this.assertProjectVisibleToSupplier(project, supplierId);
    const self = await this.prisma.supplier.findUnique({ where: { id: supplierId }, select: { status: true } });
    if (self?.status === 'BLACKLIST') {
      throw new ForbiddenException({ error: '贵单位已被列入黑名单，无法确认参与', code: 'SUPPLIER_BLACKLISTED' });
    }
    if (!['DOWNLOAD', 'SUBMIT'].includes(project.stage)) {
      throw new ConflictException({ error: '项目已进入开标或后续阶段，无法确认参与', code: 'INTENT_STAGE_CLOSED' });
    }
    if (project.deadline && project.deadline.getTime() < Date.now()) {
      throw new ConflictException({ error: '投标截止时间已过，无法确认参与', code: 'INTENT_DEADLINE_PASSED' });
    }
    // 资格条款硬闸（2026-12-11）：排在业务闸（黑名单/阶段/截标）之后——业务闸先报错；勾选校验全部先于落库。
    // 意向已在（幂等重认）不要求勾选；带了就须合法，并另落一行留痕。
    let ackSnapshot: ClauseAckSnapshot[] | null = null;
    const clauseSet = await this.qualificationClauseService!.resolveClauses(projectId);
    if (clauseSet) {
      const intentExists = await this.prisma.supplierBidIntent.findUnique({
        where: { projectId_supplierId: { projectId, supplierId } },
        select: { id: true },
      });
      if (!intentExists || (clauseAcks && clauseAcks.length > 0)) {
        ackSnapshot = validateClauseAcks(clauseSet, clauseAcks);
      }
    }
    const intent = await this.prisma.$transaction(async (tx) => {
      const row = await tx.supplierBidIntent.upsert({
        where: { projectId_supplierId: { projectId, supplierId } },
        update: {}, // 幂等：重复确认不刷新 confirmedAt（取消窗口看开标时间、与确认时刻无关——2026-12-11）
        create: { projectId, supplierId, confirmedIp: ip ?? null },
        select: { confirmedAt: true },
      });
      // 意向与勾选留痕同一事务：留痕写不进去，意向一并不落
      if (clauseSet && ackSnapshot) {
        await tx.supplierIntentClauseAck.create({
          data: { supplierId, announcementId: clauseSet.announcementId, acks: ackSnapshot, confirmedIp: ip ?? null },
        });
      }
      return row;
    });
    const submitted = await this.prisma.supplierBidSubmission.findFirst({
      where: { projectId, supplierId, status: 'submitted' },
      select: { id: true },
    });
    return { confirmed: true, confirmedAt: intent.confirmedAt, ...this.intentStateOf(project, intent.confirmedAt, !!submitted) };
  }

  /** 取消参与意向（2026-12-09 允许取消、2026-12-11 窗口改为开标前 24 小时）：距开标超 24 小时、项目仍在投标期、未投递标书。
   *  删除意向行——不另设撤回态：全部读端都以「有意向行」为已确认，删行即回到未确认，无需逐处过滤。
   *  未排开标（openTime 空）可取消；取消后可在截标前重新确认。无意向时幂等成功（并发双击兜底）。 */
  async cancelBidIntent(supplierId: string, projectId: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { id: true, stage: true, deadline: true, openTime: true, isExtractionOnly: true },
    });
    if (!project || project.isExtractionOnly) {
      throw new NotFoundException({ error: '项目不存在', code: 'NOT_FOUND' });
    }
    const intent = await this.prisma.supplierBidIntent.findUnique({
      where: { projectId_supplierId: { projectId, supplierId } },
      select: { confirmedAt: true },
    });
    if (!intent) return { cancelled: true, ...this.intentStateOf(project, null, false) };
    const blocker = this.intentCancelBlocker(project);
    if (blocker) throw new ConflictException({ error: blocker.error, code: blocker.code });
    // 已投递标书：意向是投递的前置，投递后退意向会留下「没有意向的已投标书」——先撤回标书再取消
    const submitted = await this.prisma.supplierBidSubmission.findFirst({
      where: { projectId, supplierId, status: 'submitted' },
      select: { id: true },
    });
    if (submitted) {
      throw new ConflictException({ error: '贵单位已投递，不能取消参与；如需退出，请先撤回投递文件', code: 'INTENT_CANCEL_SUBMITTED' });
    }
    await this.prisma.supplierBidIntent.deleteMany({ where: { projectId, supplierId } });
    return { cancelled: true, ...this.intentStateOf(project, null, false) };
  }

  /** 供应商项目可见性读闸（2026-10-21 边界闭环）：项目公司 ∈ APPROVED 归属 ∪ 受邀行 ∪ 本人投递。
   *  与 listBidProjects 列表隔离同口径——防拿到 id 的他司供应商直连读详情/概览/文件。
   *  precomputed（136u 顺带）：调用方已查好的名册/投递行直接复用，免得 getBidProject 里各发两次；
   *  不带则如旧自查（其余调用方零改动）。2026-12-11 资格条款流转 public：qualification-clause.service 复用 */
  async assertProjectVisibleToSupplier(
    project: { id: string; companyId?: string | null },
    supplierId: string,
    precomputed?: { invited: { id: string } | null; submitted: { id: string } | null },
  ) {
    if (!project.companyId) return; // 存量无归属（seed 已回填、写时快照兜底）——防御放行
    const [links, invited, submitted] = await Promise.all([
      this.prisma.supplierCompanyLink.findMany({
        where: { supplierId, companyId: project.companyId, status: 'APPROVED' },
        select: { companyId: true },
      }),
      precomputed
        ? Promise.resolve(precomputed.invited)
        : this.prisma.bidSupplier.findFirst({ where: { projectId: project.id, supplierId }, select: { id: true } }),
      precomputed
        ? Promise.resolve(precomputed.submitted)
        : this.prisma.supplierBidSubmission.findFirst({ where: { projectId: project.id, supplierId }, select: { id: true } }),
    ]);
    if (links.length > 0 || invited || submitted) return;
    throw new ForbiddenException({ error: '该项目不属于贵司归属公司范围', code: 'COMPANY_SCOPE_FORBIDDEN' });
  }

  async getBidProject(id: string, supplierId?: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id },
      select: {
        id: true,
        companyId: true,
        projectCode: true,
        projectManagementItemId: true,
        name: true,
        procurementMethod: true,
        openTime: true,
        deadline: true,
        downloadDeadline: true,
        stage: true,
        riskNote: true,
        isExtractionOnly: true,
        bondRequired: true,
        bondAmount: true,
        scope: true,
        qualification: true,
        contact: true,
        qualityRequirement: true,
        createdAt: true,
        clarifications: {
          orderBy: { createdAt: 'asc' },
          select: { id: true, type: true, question: true, issuer: true, reply: true, createdAt: true },
        },
        roundMode: true,
        currentRoundNo: true,
        openingFieldConfig: true,
        _count: { select: { suppliers: true } },
        // C9（第四波验收根修）：解密窗口时点下发——供应商大厅倒计时数据源
        // （此前 select 无此字段，前端读 openingSession 恒 undefined=死功能）
        // handoverAt（2026-11-05）：完成开标·移交只写 handoverAt 不改 stage——
        // 供应商大厅交流面板需据此判定「开标已结束」，否则误显「尚未组建开标会话」
        openingSession: { select: { decryptWindowStart: true, decryptWindowEnd: true, pausedAt: true, handoverAt: true, exchangeControl: true } }, // exchangeControl（2026-11-17 生产反馈）：ChatPanel 控制态原仅 WS 事件驱动——供应商中途进入/事件丢失时禁言不生效
      },
    });
    // 影子项目（自定义抽取）不对供应商可见
    if (project?.isExtractionOnly) {
      throw new NotFoundException({ error: '项目不存在', code: 'NOT_FOUND' });
    }
    // 公司隔离读闸（2026-10-21 边界闭环）：按 id 直取不再泄露他司项目——
    // 可见 = 项目公司 ∈ APPROVED 归属 ∪ 受邀行（存量跨公司邀请）∪ 本人投递过。
    // 136u 顺带：名册/投递行先查一次，可见性闸、member 判定、意向 submitted 共用
    // （原先闸与 member 各发一次名册查询、闸与意向状态各发一次投递查询，共 2+2 次）——
    // 投递行多取 status，意向 submitted 由它派生（等价布尔）；companyId 为空的防御放行也照常有 member。
    const [preInvited, preSubmitted] = project && supplierId
      ? await Promise.all([
          this.prisma.bidSupplier.findFirst({ where: { projectId: project.id, supplierId }, select: { id: true } }),
          this.prisma.supplierBidSubmission.findFirst({ where: { projectId: project.id, supplierId }, select: { id: true, status: true } }),
        ])
      : [null, null];
    if (project && supplierId) {
      await this.assertProjectVisibleToSupplier(project, supplierId, { invited: preInvited, submitted: preSubmitted });
    }
    if (project) {
      // 意向状态富化（2026-11-12）：供应商端按钮三态单一事实源
      // （intentConfirmable 仅窗口派生——applicable 另判，与确认端点闸门同源；
      // 2026-12-09 增可取消与取消截止，与取消端点闸门同源）
      if (supplierId) {
        const [applicable, intent] = await Promise.all([
          this.isIntentApplicable(id),
          this.prisma.supplierBidIntent.findUnique({
            where: { projectId_supplierId: { projectId: id, supplierId } },
            select: { confirmedAt: true },
          }),
        ]);
        (project as any).intentApplicable = applicable;
        (project as any).myIntentConfirmedAt = intent?.confirmedAt ?? null;
        Object.assign(project as any, this.intentStateOf(project, intent?.confirmedAt ?? null, preSubmitted?.status === 'submitted'));
      }
      // 名册（BidSupplier）成员判定：澄清答疑剥离、采购邀请书文件预览（136j）与
      // 谈判采购文件摘要（136u）三者共用——都只对本项目投标成员开放。
      const member = preInvited;
      // 澄清答疑记录仅本项目投标成员可见——非成员（浏览机会的供应商）剥离，
      // 防评标期澄清答复（可能含他方商务信息）泄露给任意登录供应商（评标保密）。
      if (supplierId && !member) {
        project.clarifications = [];
      }
      // 脱敏：供应商提问(type=question)的 issuer 含竞对企业名，开标前属保密信息（防串标/围标）；
      // 管理端发起的澄清/通知(type=clarification 等)保留 issuer。
      project.clarifications = project.clarifications.map((c) => ({
        ...c,
        issuer: c.type === 'question' ? '供应商' : c.issuer,
      }));

      // 富化：查关联招标公告（relatedProjectCode + type=BID_NOTICE）——公告存业务编号（ZJ-xxx）、
      // 项目内部是 BID-时间戳，两个编号都试，撞号按 metadata.projectCode 校正。attachments
      // （2026-10-28）：公告附件随正文一并提供（:3004 项目机会详情下载入口，与公告中心/信息门户
      // 同源；本侧不受公示期满影响，同 resolveOwnAnnouncement 只硬过滤 status 裁定）。
      const announcement = await this.resolveOwnAnnouncement(project, {
        title: true, content: true, summary: true, publishDate: true, metadata: true, companyName: true,
        attachments: {
          select: {
            id: true, title: true, createdAt: true,
            fileAsset: { select: { id: true, originalName: true, size: true, mimeType: true } },
          },
        },
      });
      (project as any).announcement = announcement && {
        ...announcement,
        attachments: ((announcement as any).attachments ?? []).map((a: any) => ({
          id: a.id,
          title: a.title || a.fileAsset?.originalName,
          name: a.fileAsset?.originalName,
          size: a.fileAsset?.size ?? null,
          mimeType: a.fileAsset?.mimeType ?? null,
          url: `/api/announcements/attachments/${a.id}/download`,
        })),
      };

      // 无关联公告时（谈判/邀请采购以邀请书代替公告）：优先挂采购邀请书 DOCX（:3005 邀请流程
      // 导出落 MinIO 的公文，key=general/invitation/{业务编号}/{ts}.docx），详情页在线预览原文；
      // 无邀请书文件时退回 RSVP 回执摘要（title + summary 结构化字段）。
      // 136j：文件预览只挂名册（BidSupplier）内的受邀供应商——下载口本就只放行受邀，
      // 名册外（公司归属可见）挂了必然 403；RSVP 回退按本人回执自滤，不受此限。
      if (!announcement && member) {
        const codes = await this.resolveAnnouncementCodes(project);
        const letterAsset = codes.length > 0
          ? await this.prisma.fileAsset.findFirst({
              where: { OR: codes.map((c) => ({ key: { startsWith: `general/invitation/${c}/` } })) },
              orderBy: { createdAt: 'desc' },
              select: { id: true, originalName: true },
            })
          : null;
        if (letterAsset) {
          (project as any).invitationLetter = {
            kind: 'file',
            fileAssetId: letterAsset.id,
            url: `/api/upload/files/${letterAsset.id}`,
            fileName: letterAsset.originalName,
          };
        }
      }
      if (!announcement && !(project as any).invitationLetter && supplierId && project.projectManagementItemId) {
        // RSVP.projectId 双 id 空间（2026-10-16 生成端规范化为 BidProject id；旧轨行为 PMI id）——
        // 详情侧按双 id 命中，防新轨回执漏查（2026-10-19 谈判采购适应性回归修复）
        const rsvp = await this.prisma.invitationRsvp.findFirst({
          where: {
            supplierId,
            projectId: { in: [project.id, project.projectManagementItemId].filter(Boolean) as string[] },
          },
          orderBy: { createdAt: 'desc' },
          select: { title: true, summary: true, status: true, expiresAt: true, respondedAt: true },
        });
        if (rsvp) {
          let summaryFields: Record<string, string> | null = null;
          try {
            const parsed = typeof rsvp.summary === 'string' ? JSON.parse(rsvp.summary) : rsvp.summary;
            if (parsed && typeof parsed === 'object') summaryFields = parsed;
          } catch { /* summary 非 JSON 则不渲染字段表 */ }
          (project as any).invitationLetter = {
            kind: 'rsvp',
            title: rsvp.title,
            summaryFields,
            status: rsvp.status,
            expiresAt: rsvp.expiresAt,
            respondedAt: rsvp.respondedAt,
          };
        }
      }
      // 谈判采购适应性（2026-10-19）：详情页与列表同源下发谈判配置摘要——采购文件卡片
      // （窗口/下载模式/文件数）据此渲染，谈判项目不再恒「暂无采购文件」。
      // 136u：摘要只对本项目名册成员下发——清单/下载端点按名册行拦（assertNegotiationAccess
      // NOT_INVITED），名册外（公司归属可见）挂了必然 403；与 136j 邀请书同口径，非成员
      // 不出下载入口（前端落 bidDoc 公告轨或「暂无采购文件」空态）。列表（listBidProjects）
      // 富化同口径已收口——列表行按钮同样直调名册闸下载端点，勿再放开。
      if (member) {
        const negoConfigs = await this.fetchNegotiationConfigs([project.id]);
        (project as any).negotiation = negoConfigs[project.id] || null;
      } else {
        (project as any).negotiation = null;
      }
      // 2026-12-14：下发生效唱标字段配置与配置指纹（供应商投递页渲染附加项及防陈旧配置校验用）
      (project as any).openingFieldConfig = resolveOpeningFieldConfig(project);
      (project as any).openingFieldConfigHash = computeOpeningFieldConfigHash(project);
    }
    // 编号覆盖放最后：公告查找已完成，仅展示层换业务编号
    if (project) return this.resolveDisplayCode(project);
    return project;
  }

  /**
   * 根据招标项目 ID 查找关联的招标文件（通过公告的 relatedProjectCode 关联），
   * 返回当前供应商的访问权限状态。无关联文件时返回 null。
   */
  async getBidProjectDocument(projectId: string, supplierId: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { id: true, projectCode: true, projectManagementItemId: true, downloadDeadline: true, companyId: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'PROJECT_NOT_FOUND' });
    // 公司隔离读闸（2026-10-21）：与详情/概览同口径
    await this.assertProjectVisibleToSupplier(project, supplierId);

    // 采购文件下载截止时间 gate：超时不可下载
    if (project.downloadDeadline && project.downloadDeadline.getTime() < Date.now()) {
      throw new BadRequestException({ error: '采购文件下载时间已截止', code: 'DOWNLOAD_DEADLINE_PASSED' });
    }

    // R-2：临时供应商权限过期禁止下载招标文件（业务侧兜底，防过期供应商获取文件）
    const self = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
      select: { isTemporary: true, temporaryExpiresAt: true },
    });
    if (self?.isTemporary && self.temporaryExpiresAt && self.temporaryExpiresAt < new Date()) {
      throw new BadRequestException({ error: '临时供应商权限已过期，无法下载', code: 'TEMPORARY_EXPIRED' });
    }

    // 查找关联的招标公告（BID_NOTICE）——公告存业务编号、项目内部是 BID-时间戳，两个编号都试；撞号时按 metadata.projectCode 校正
    const announcement = await this.resolveOwnAnnouncement(project, { id: true });
    if (!announcement) return null;

    // 检查是否已上传招标文件
    const bidDoc = await this.prisma.bidDocument.findUnique({
      where: { announcementId: announcement.id },
      select: { id: true, supersededByAnnouncementId: true },
    });
    if (!bidDoc) return null;

    // 变更采购文件换源（2026-11-20 用户裁定）：原采购公告文件已被变更公告替换 →
    // 项目机会直接取变更公告上的新文件（下载走同一链路，getForSupplier 已放开 CHANGE_NOTICE）。
    // 加固：追链至最终文件（正常发布联动恒一跳；此处防御历史/异常成链，限深 5 防环）
    let resolveAnnouncementId = announcement.id;
    for (let hop = 0; hop < 5; hop++) {
      const doc = await this.prisma.bidDocument.findUnique({
        where: { announcementId: resolveAnnouncementId },
        select: { supersededByAnnouncementId: true, announcement: { select: { status: true } } },
      });
      if (!doc?.supersededByAnnouncementId || doc.announcement.status !== 'PUBLISHED') break;
      const next = await this.prisma.bidDocument.findUnique({
        where: { announcementId: doc.supersededByAnnouncementId },
        select: { announcement: { select: { status: true } } },
      });
      if (!next || next.announcement.status !== 'PUBLISHED') break;
      resolveAnnouncementId = doc.supersededByAnnouncementId;
    }

    // 委托 BidDocumentService 处理权限/付费/下载状态
    return this.bidDocumentService.getForSupplier(resolveAnnouncementId, supplierId);
  }

  // Bid Submissions

  private async assertCanSubmitBid(supplierId: string, projectId: string) {
    const [supplier, project] = await Promise.all([
      this.prisma.supplier.findUnique({ where: { id: supplierId } }),
      this.prisma.bidProject.findUnique({
        where: { id: projectId },
        select: { id: true, projectCode: true, stage: true, deadline: true, projectManagementItemId: true, procurementMethod: true, bondRequired: true, openingFieldConfig: true },
      }),
    ]);

    if (!supplier) throw new BadRequestException({ error: '供应商不存在', code: 'NOT_FOUND' });
    if (supplier.status !== 'APPROVED') {
      throw new BadRequestException({ error: '供应商未通过审核，无法投标', code: 'NOT_APPROVED' });
    }
    // R-2：临时供应商过期禁止投标（draft+submit 共用入口，比 单点更彻底）
    if (supplier.isTemporary && supplier.temporaryExpiresAt && supplier.temporaryExpiresAt < new Date()) {
      throw new BadRequestException({ error: '临时供应商权限已过期，无法投标', code: 'TEMPORARY_EXPIRED' });
    }
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'PROJECT_NOT_FOUND' });
    if (project.stage !== 'DOWNLOAD' && project.stage !== 'SUBMIT') {
      throw new BadRequestException({ error: '当前项目已进入开标或后续阶段，无法投递', code: 'PROJECT_NOT_SUBMITTING' });
    }
    if (project.deadline.getTime() < Date.now()) {
      throw new BadRequestException({ error: '投标截止时间已过', code: 'DEADLINE_PASSED' });
    }
    // G3 权威兜底（放宽口径，2026-09-04 与门户可见性同口径；2026-11-12 流程互换后口径）：
    // 公告公开型（询比/竞价/谈判/公开招标等，默认）已发布招标公示 → 全体供应商可投递；
    // 邀请域方式（邀请招标/直接采购，见 INVITATION_SCOPED_METHODS）不经公告——投递须
    // 「已接受邀请回执（InvitationRsvp ACCEPTED，projectId=PMI id）或已在候选名单
    // （BidSupplier 行）」二者其一。
    const invitationRequired = INVITATION_SCOPED_METHODS.has(project.procurementMethod);
    const noticeCodes = await this.resolveAnnouncementCodes(project);
    const notice = noticeCodes.length > 0
      ? await this.prisma.announcement.findFirst({
          where: { relatedProjectCode: { in: noticeCodes }, type: 'BID_NOTICE', status: 'PUBLISHED' },
          select: { id: true },
        })
      : null;
    if (!notice || invitationRequired) {
      const [inPool, acceptedRsvp] = await Promise.all([
        this.prisma.bidSupplier.findFirst({ where: { projectId, supplierId }, select: { id: true } }),
        project.projectManagementItemId
          ? this.prisma.invitationRsvp.findFirst({
              where: { supplierId, projectId: project.projectManagementItemId, status: 'ACCEPTED' },
              select: { id: true },
            })
          : Promise.resolve(null),
      ]);
      if (!inPool && !acceptedRsvp) {
        throw new BadRequestException({
          error: invitationRequired
            ? '该项目仅面向受邀供应商，暂未见您的受邀确认记录'
            : '该项目尚未发布采购公告，也未见您的受邀确认记录，暂无法投递',
          code: invitationRequired ? 'INVITATION_REQUIRED' : 'BID_NOTICE_REQUIRED',
        });
      }
    }

    return { supplier, project };
  }

  private async assertCanSaveBidDraft(supplierId: string, projectId: string) {
    const [supplier, project] = await Promise.all([
      this.prisma.supplier.findUnique({ where: { id: supplierId } }),
      this.prisma.bidProject.findUnique({
        where: { id: projectId },
        select: { id: true, stage: true, deadline: true, openingFieldConfig: true },
      }),
    ]);

    if (!supplier) throw new BadRequestException({ error: '供应商不存在', code: 'NOT_FOUND' });
    if (supplier.status !== 'APPROVED') {
      throw new BadRequestException({ error: '供应商未通过审核，无法保存投标草稿', code: 'NOT_APPROVED' });
    }
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'PROJECT_NOT_FOUND' });
    if (project.stage !== 'DOWNLOAD' && project.stage !== 'SUBMIT') {
      throw new BadRequestException({ error: '当前项目不允许保存投标草稿', code: 'PROJECT_NOT_DRAFTABLE' });
    }
    if (project.deadline.getTime() < Date.now()) {
      throw new BadRequestException({ error: '投标截止时间已过', code: 'DEADLINE_PASSED' });
    }

    return { supplier, project };
  }

  async submitBid(supplierId: string, projectId: string, data: BidSubmissionData, ip?: string | null) {
    // Check if already submitted
    const existing = await this.prisma.supplierBidSubmission.findUnique({
      where: { supplierId_projectId: { supplierId, projectId } },
    });
    if (existing && existing.status === 'submitted') {
      throw new BadRequestException({ error: '已投递，不可重复投递', code: 'ALREADY_SUBMITTED' });
    }

    // 临时供应商权限过期禁止投标（登录拦截外的业务侧兜底，防投标后过期）
    // W9-②（CTS A-215）：黑名单主体禁止投递——业务侧兜底（登录不拦，投递/下载硬拒）
    const self = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
      select: { isTemporary: true, temporaryExpiresAt: true, status: true },
    });
    if (self?.status === 'BLACKLIST') {
      throw new ForbiddenException({ error: '贵单位已被列入黑名单，禁止参与投标', code: 'SUPPLIER_BLACKLISTED' });
    }
    if (self?.isTemporary && self.temporaryExpiresAt && self.temporaryExpiresAt < new Date()) {
      throw new BadRequestException({ error: '临时供应商权限已过期，无法投标', code: 'TEMPORARY_EXPIRED' });
    }

    // 履约闸（2026-11-12）：公开项目须先确认参与意向（邀请制/谈判豁免）
    await this.assertBidIntentConfirmed(supplierId, projectId);

    // 前端「完整标书/拆分文件」字段归一到三角色契约，供前置归属校验使用。
    normalizeBidFileAssets(data);

    const { supplier } = await this.assertCanSubmitBid(supplierId, projectId);
    await this.assertBidFileAssetsOwnedByUser(supplier.userId, [
      data.technicalFileAssetId,
      data.businessFileAssetId,
      data.coverLetterAssetId,
      data.bidBondAssetId,
    ]);

    // ── SCCA dual-v3 轨（阶段2，2026-10-14）──
    // operationId+signP7 → CaVerificationService 验签 → CAS 版本快照 + outbox
    if (data.operationId && data.signatureFormat === 'scca-pkcs7-base64' && data.signP7) {
      return this.submitBidV3(supplierId, projectId, data, ip);
    }

    // ═══ 服务端投递入口仅接受新版双信封（dual-v3，本地票 136m，2026-12-04）═══
    // 旧轨（平台代解密）已于 2026-10-14 停用；前端自 2026-10-13 起亦不再产出 dual-v2 投递。
    // 读端解密能力与历史证据查询保留，投递入口不再接受任何非 dual-v3 提交。
    throw new BadRequestException({
      error: '原投递方式已停用——请绑定 CA U盾，使用新版双信封加密投递',
      code: 'LEGACY_TRACK_CLOSED',
    });
  }

  async saveBidDraft(supplierId: string, projectId: string, data: BidSubmissionData) {
    // 履约闸（2026-11-12）：公开项目须先确认参与意向（邀请制/谈判豁免）——先于既有闸门，保证 INTENT_REQUIRED 优先可见
    await this.assertBidIntentConfirmed(supplierId, projectId);
    const { supplier, project } = await this.assertCanSaveBidDraft(supplierId, projectId);
    normalizeBidFileAssets(data); // 归一前端完整/拆分模型
    // 草稿不做信封验签；pickBidSubmissionFields 不透传 envelope/envelopeVersion，草稿落库天然不含信封字段。
    await this.assertBidFileAssetsOwnedByUser(supplier.userId, [
      data.technicalFileAssetId,
      data.businessFileAssetId,
      data.coverLetterAssetId,
      data.bidBondAssetId,
    ]);

    // 2026-12-14：若携带附加唱标项草稿，按项目当前配置清洗（仅留非固定键、trim、≤200 字）；空对象落 Prisma.JsonNull
    const customFieldsPatch: { customFields?: Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput } = {};
    if (data.customFields !== undefined) {
      const cleaned = sanitizeDraftCustomFields(resolveOpeningFieldConfig(project).fields, data.customFields);
      customFieldsPatch.customFields = Object.keys(cleaned).length > 0
        ? (cleaned as unknown as Prisma.InputJsonValue)
        : Prisma.JsonNull;
    }

    const existing = await this.prisma.supplierBidSubmission.findUnique({
      where: { supplierId_projectId: { supplierId, projectId } },
    });

    if (existing) {
      // 【安全】已递交/已撤回的记录不可经草稿端点改写——否则绕过 submitBid 的验签/信封/截止闸门。
      // 已撤回的也不放行（2026-12-02 用户裁定）：撤回后改完直接重新投递，不回到草稿
      //（行回到草稿，名册上的「已撤回」就没了，那一版的快照还会被「删除草稿」连带删掉）
      if (existing.status === 'withdrawn') {
        // 与已递交分开说：撤回过的人看到「请先撤回」会不知所措。
        // 点过来的人刚试着存草稿——先说为什么不行，再说下一步；说法与提交页的提示条一致
        throw new BadRequestException({ error: '投递文件已撤回，不能另存草稿；修改后请直接重新投递', code: 'WITHDRAWN_NOT_DRAFT' });
      }
      if (existing.status !== 'draft') {
        throw new BadRequestException({ error: '投递后不可再保存草稿（如需修改请先撤回）', code: 'NOT_DRAFT' });
      }
      // 两处返回整行直达供应商——统一剔除 submittedIp（草稿行本不落 IP，预防性收口；口径同 getMySubmissions）
      return this.prisma.supplierBidSubmission.update({
        where: { id: existing.id },
        omit: { submittedIp: true },
        data: { ...pickBidSubmissionFields(data), ...customFieldsPatch },
      });
    }

    return this.prisma.supplierBidSubmission.create({
      omit: { submittedIp: true },
      data: { supplierId, projectId, ...pickBidSubmissionFields(data), ...customFieldsPatch, status: 'draft' },
    });
  }

  /**
   * A-88：删除未递交的投标草稿。与保存草稿同闸门（截止前）；已提交须走撤回（withdrawSubmission），
   * 已撤回的行不可删除（整行删会连带删掉它的版本快照）。
   */
  async deleteBidDraft(supplierId: string, projectId: string) {
    await this.assertCanSaveBidDraft(supplierId, projectId);
    const existing = await this.prisma.supplierBidSubmission.findUnique({
      where: { supplierId_projectId: { supplierId, projectId } },
    });
    if (!existing) throw new BadRequestException({ error: '草稿不存在', code: 'DRAFT_NOT_FOUND' });
    if (existing.status !== 'draft') {
      // 已撤回的按已撤回说——「请使用撤回」对撤回过的人是句空话
      if (existing.status === 'withdrawn') {
        throw new BadRequestException({ error: '已撤回的投递文件不可删除', code: 'DRAFT_NOT_DELETABLE' });
      }
      throw new BadRequestException({ error: '投递后不可删除，请先撤回', code: 'DRAFT_NOT_DELETABLE' });
    }
    await this.prisma.supplierBidSubmission.delete({ where: { id: existing.id } });
    return { deleted: true };
  }

  /* ── dual-v3 补传链（阶段2.5 T1）── */

  /**
   * 补传锚点下发：roles 明文哈希锚点 + sealedFields（客户端盾复原 fields+nonce 重封）
   * + fieldsCommit——全部取自 SubmissionVersion 冻结快照（防 submission 行内篡改：
   * 补传闸比对的是签名覆盖的历史版本，不是当前行）。
   */
  async getReuploadContext(supplierId: string, projectId: string) {
    const member = await this.prisma.bidSupplier.findFirst({ where: { projectId, supplierId }, select: { id: true } });
    if (!member) {
      throw new ForbiddenException({ error: '未参与该项目，无权获取补传上下文', code: 'NOT_PROJECT_MEMBER' });
    }
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { stage: true } });
    if (!project || project.stage !== 'OPENING') {
      throw new BadRequestException({ error: '仅开标阶段可补传', code: 'PROJECT_NOT_OPENING' });
    }
    const submission = await this.prisma.supplierBidSubmission.findUnique({
      where: { supplierId_projectId: { supplierId, projectId } },
    });
    if (!submission || submission.status !== 'submitted') {
      throw new BadRequestException({ error: '供应商未投递，没有可补传的文件', code: 'NO_SUBMISSION' });
    }
    const track = resolveEnvelopeVersion(submission);
    if (track !== 'dual-v3') {
      throw new BadRequestException({ error: '该供应商未使用新版双信封加密投递，请走对应补传通道', code: 'NOT_DUAL_TRACK' });
    }
    const versionRow = await this.prisma.submissionVersion.findUnique({
      where: { submissionId_revision: { submissionId: submission.id, revision: submission.revision } },
    });
    if (!versionRow) {
      throw new BadRequestException({ error: '版本快照缺失，无法获取补传锚点', code: 'VERSION_SNAPSHOT_MISSING' });
    }
    const env = versionRow.envelope as unknown as DualV3Envelope;
    const roles = (Object.entries(env.files ?? {}) as Array<[string, { plainSha256: string; plainBytes: number }]>)
      .filter(([, e]) => !!e)
      .map(([role, e]) => ({ role, plainSha256: e.plainSha256, plainBytes: e.plainBytes }));
    return {
      baseRevision: submission.revision,
      fieldsCommit: env.fieldsCommit,
      roles,
      sealedFields: env.sealedFields,
    };
  }

  /**
   * dual-v3 补传（阶段2.5 T2）：解密异常恢复走版本推进——新信封六闸全过后
   * CAS 推进 revision+1（SubmissionVersion 链即审计链，不撤回）。
   * 六闸：阶段门/op 门/context 交叉/明文锚点（vs 版本快照）/改价（fieldsCommit vs 快照）/
   * 角色保全 + 新 assetId 归属 + 外层实算交叉（staged 资产 sha==entry.outerSha256）。
   * 事务：CAS → SubmissionVersion(rev+1) → submission（信封换新+outerDecryptedAt/innerAssets
   * 重置——解密链按新版本重跑）→ bidSupplier 重置 PENDING → 监督日志 → op CAS commit。
   * DecryptExecution 新 revision 自然开新槽（唯一键含 revision）；旧 C_inner（对象键含旧
   * revision）留存为证据不清理。
   */
  async reuploadBidV3(
    supplierId: string,
    projectId: string,
    data: { operationId: string; signatureFormat: string; signP7: string; baseRevision?: number },
  ) {
    // ── ① 阶段门 + 投递行 ──
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { stage: true } });
    if (!project || project.stage !== 'OPENING') {
      throw new BadRequestException({ error: '仅开标阶段可补传', code: 'PROJECT_NOT_OPENING' });
    }
    const submission = await this.prisma.supplierBidSubmission.findUnique({
      where: { supplierId_projectId: { supplierId, projectId } },
    });
    if (!submission || submission.status !== 'submitted') {
      throw new BadRequestException({ error: '供应商未投递，没有可补传的文件', code: 'NO_SUBMISSION' });
    }
    if (submission.envelopeVersion !== 'dual-v3') {
      throw new BadRequestException({ error: '该供应商未使用新版双信封加密投递，请走对应补传通道', code: 'NOT_DUAL_TRACK' });
    }

    // ── ② op 门（purpose/status/归属）+ 冻结信封 ──
    const op = await this.prisma.caOperation.findUnique({ where: { id: data.operationId } });
    if (!op || op.subjectId !== supplierId) {
      throw new BadRequestException({ error: '操作不存在或非本人', code: 'OPERATION_INVALID' });
    }
    if (op.purpose !== 'reupload') {
      throw new BadRequestException({ error: `purpose='${op.purpose}' 非 reupload`, code: 'PURPOSE_MISMATCH' });
    }
    if (op.status !== 'PAYLOAD_READY') {
      throw new ConflictException({ error: '操作已提交或已失效，请重新发起', code: 'OPERATION_NOT_COMMITTABLE' });
    }
    const payload = op.result as { canonical?: string; canonicalSha256?: string } | null;
    if (!payload?.canonical) {
      throw new BadRequestException({ error: '操作尚未冻结信封载荷', code: 'OPERATION_PAYLOAD_REQUIRED' });
    }
    const envelope = JSON.parse(payload.canonical) as DualV3Envelope;
    const ctx = envelope.context ?? ({} as Record<string, unknown>);

    // ── ③ context 交叉（revision=当前+1=即将分配的新版本）+ 归属 ──
    const newRev = submission.revision + 1;
    if (ctx.projectId !== projectId || ctx.supplierId !== supplierId || ctx.revision !== newRev
      || (typeof ctx.submissionId === 'string' && ctx.submissionId && ctx.submissionId !== submission.id)) {
      throw new BadRequestException({ error: '信封 context 与补传上下文不符（projectId/supplierId/revision/submissionId）', code: 'ENVELOPE_CONTEXT_MISMATCH' });
    }
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId }, select: { id: true, name: true, userId: true },
    });
    if (!supplier) throw new BadRequestException({ error: '供应商不存在', code: 'NOT_FOUND' });
    const newAssetIds = (Object.values(envelope.files ?? {}) as Array<{ assetId?: string } | undefined>)
      .map((e) => e?.assetId).filter((v): v is string => !!v);
    if (newAssetIds.length > 0) {
      const assets = await this.prisma.fileAsset.findMany({
        where: { id: { in: newAssetIds } }, select: { id: true, uploaderId: true, sha256: true },
      });
      const byId = new Map(assets.map((a) => [a.id, a]));
      for (const id of newAssetIds) {
        const a = byId.get(id);
        if (!a) throw new BadRequestException({ error: `暂存资产不存在: ${id}`, code: 'FILE_NOT_OWNED' });
        if (a.uploaderId !== supplier.userId) {
          throw new BadRequestException({ error: '投递文件无权使用（暂存资产非本司上传）', code: 'FILE_NOT_OWNED' });
        }
      }
    }

    // ── ④ P7 验签（事务外，冻结 canonical） ──
    const binding = await this.prisma.supplierCert.findFirst({
      where: { supplierId, bindingStatus: 'ACTIVE', credentialScheme: 'scca-pkcs7' },
      include: { signingCaCertificate: true },
    });
    if (!binding?.signingCaCertificate) {
      throw new BadRequestException({ error: '尚未绑定 CA 证书（U盾），请先在「证书与U盾」页完成绑定后重试', code: 'CA_NOT_BOUND' });
    }
    const verification = await this.caVerificationService!.verifySignature({
      p7B64: data.signP7,
      expectedToSign: payload.canonical,
      purpose: 'bind',
      expectedSignCert: {
        serialHex: binding.signingCaCertificate.serialHex,
        sha256: binding.signingCaCertificate.sha256Fingerprint,
      },
    });
    if (!verification.ok) {
      throw new BadRequestException({ error: verificationFailedMessage('补传投递文件的签名', verification.code), code: verification.code });
    }

    // ── ⑤ 锚点闸（全部 vs 版本快照——签名覆盖的历史版本，非当前行） ──
    const snapshot = await this.prisma.submissionVersion.findUnique({
      where: { submissionId_revision: { submissionId: submission.id, revision: submission.revision } },
    });
    if (!snapshot) {
      throw new BadRequestException({ error: '版本快照缺失，无法校验补传', code: 'VERSION_SNAPSHOT_MISSING' });
    }
    const oldEnv = snapshot.envelope as unknown as DualV3Envelope;
    if (envelope.fieldsCommit !== oldEnv.fieldsCommit) {
      throw new BadRequestException({ error: '唱标字段密封件不得变更（补传仅恢复文件，明文哈希锚点与承诺须与原版一致）', code: 'FIELDS_COMMIT_CHANGED' });
    }
    type V3Entry = NonNullable<DualV3Envelope['files'][keyof DualV3Envelope['files']]>;
    // M-1（终审）：角色集合双向相等——丢角色（ROLE_LOST）与塞新角色（改版面）都不允许
    const oldRoles = new Set(Object.keys(oldEnv.files ?? {}));
    const newRoles = new Set(Object.keys(envelope.files ?? {}));
    for (const r of oldRoles) if (!newRoles.has(r)) {
      throw new BadRequestException({ error: `新信封丢失 ${r} 密封件（角色保全闸）`, code: 'ROLE_LOST' });
    }
    for (const r of newRoles) if (!oldRoles.has(r)) {
      throw new BadRequestException({ error: `新信封携带原版没有的 ${r} 密封件（角色集合不得变更）`, code: 'ROLE_LOST' });
    }
    for (const [role, oldEntry] of Object.entries(oldEnv.files ?? {}) as Array<[string, V3Entry]>) {
      const newEntry = (envelope.files ?? {})[role as keyof typeof envelope.files] as V3Entry | undefined;
      if (newEntry && newEntry.plainSha256 !== oldEntry.plainSha256) {
        throw new BadRequestException({ error: `${role} 文件明文 SHA-256 与原版快照不一致（密文可重封、明文不可替换）`, code: 'PLAIN_HASH_MISMATCH' });
      }
    }
    for (const [role, newEntry] of Object.entries(envelope.files ?? {}) as Array<[string, V3Entry]>) {
      const staged = await this.prisma.fileAsset.findUnique({ where: { id: newEntry.assetId }, select: { sha256: true } });
      if (!staged || staged.sha256 !== newEntry.outerSha256) {
        throw new BadRequestException({ error: `${role} 外层密文哈希与暂存资产实算值不符（疑似调包或截断）`, code: 'OUTER_HASH_MISMATCH' });
      }
    }

    // ── T4（阶段2.5）：补传重备——新 C_outer 固化 revision=newRev 备份行（版本维度共存） ──
    const roster = await this.prisma.bidSupplier.findFirst({
      where: { projectId, supplierId }, select: { receiptNo: true },
    });
    const reStaged: StagedBackup[] = [];
    const reStagedKeys: string[] = [];
    try {
      type V3EntryR = NonNullable<DualV3Envelope['files'][keyof DualV3Envelope['files']]>;
      for (const [role, newEntry] of Object.entries(envelope.files ?? {}) as Array<[string, V3EntryR]>) {
        const stagedAsset = await this.prisma.fileAsset.findUnique({
          where: { id: newEntry.assetId },
          select: { id: true, key: true, sha256: true, size: true },
        });
        // N13-A（2026-11-20b 复核轮）：行缺失不再静默跳过备份（原 continue 短路 M-2 硬中止）
        assertStagedAssetIntact(role, newEntry, stagedAsset);
        const staged = await this.bidBackup.stageBackup({
          projectId, supplierId,
          fileRole: role as BackupFileRole,
          fileAssetId: stagedAsset.id,
          sealedPath: stagedAsset.key,
          sourceCopy: {
            sourceKey: stagedAsset.key,
            sha256: stagedAsset.sha256 ?? newEntry.outerSha256,
            size: stagedAsset.size ?? newEntry.outerBytes,
          },
          wrappedDek: JSON.stringify({ kself: newEntry.kself.value, kadmin: newEntry.kadmin.value, adminCertId: newEntry.kadmin.adminCertId }),
          plaintextSha256: newEntry.plainSha256,
        });
        // M-2：补传统款硬中止
        if (!staged) {
          throw new BadRequestException({
            error: `补传统份备份固化失败（${role}）——请稍后重试或联系管理员`,
            code: 'BACKUP_REQUIRED',
          });
        }
        reStaged.push(staged); reStagedKeys.push(staged.backupKey);
      }
    } catch (err) {
      for (const k of reStagedKeys) { try { await minioClient.removeObject(MINIO_BUCKET, k); } catch { /* best-effort */ } }
      throw err;
    }

    // ── ⑥ 事务：CAS → 版本快照 → 状态重置 → op commit ──
    try {
      return await this.prisma.$transaction(async (tx) => {
        const baseRevision = data.baseRevision ?? submission.revision;
        if (baseRevision !== submission.revision) {
          throw new ConflictException({ error: '版本冲突，请刷新后重试', code: 'REVISION_CONFLICT' });
        }
        await tx.submissionVersion.create({
          data: {
            submissionId: submission.id, revision: newRev,
            envelope: envelope as any, envelopeHash: payload.canonicalSha256!,
            operationId: data.operationId,
          },
        });
        await tx.supplierBidSubmission.update({
          where: { id: submission.id },
          data: {
            revision: newRev,
            envelope: envelope as any,
            // T12 钉死口径（v2 同款）：换新 C_outer 后必须重置解外层标记+归属链——
            // 否则 decryptOuterOneV3 幂等跳过旧标记，新 C_outer 永不重解
            outerDecryptedAt: null,
            innerAssets: Prisma.DbNull,
          },
        });
        await tx.bidSupplier.updateMany({
          where: { projectId, supplierId },
          data: { decryptStatus: 'PENDING', decryptError: null, decryptedAt: null },
        });
        await tx.bidSupervisionLog.create({
          data: {
            projectId, time: new Date(), role: '供应商', target: supplier.name,
            action: 'v3 补传（版本推进）',
            result: `revision ${submission.revision}→${newRev}（明文哈希锚点与承诺一致，信封已重签，待重新解外层）`,
            riskFlag: '高风险',
          },
        });
        // T4：补传备份固化（事务内——revision 维度新行，与原版共存）
        for (const staged of reStaged) {
          await this.bidBackup.persistBackup(tx, staged, {
            projectId, supplierId, receiptNo: roster?.receiptNo ?? null,
            submittedAt: new Date(), backupSource: 'submission',
            cryptoVersion: 'dual-envelope-v3',
            submissionId: submission.id, revision: newRev,
          });
        }
        const commit = await tx.caOperation.updateMany({
          where: { id: data.operationId, status: 'PAYLOAD_READY' },
          data: { status: 'COMMITTED', result: { success: true, submissionId: submission.id, revision: newRev } as any },
        });
        if (commit.count === 0) {
          throw new ConflictException({ error: '操作已被提交，请重新发起', code: 'OPERATION_NOT_COMMITTABLE' });
        }
        return { submissionId: submission.id, revision: newRev };
      });
    } catch (err: any) {
      for (const k of reStagedKeys) { try { await minioClient.removeObject(MINIO_BUCKET, k); } catch { /* best-effort */ } }
      if (err?.code === 'P2002') {
        throw new ConflictException({ error: '版本冲突，请刷新后重试', code: 'REVISION_CONFLICT' });
      }
      throw err;
    }
  }

  /**
   * 2026-12-14：校验供应商提交时的唱标字段配置指纹是否仍是项目当前最新配置。
   * 传入指纹不符，或项目已配置附加唱标项但客户端未传指纹 → 409 OPENING_FIELD_CONFIG_CHANGED；
   * 仅默认 4 项且未传指纹向后兼容放行。
   */
  private assertOpeningFieldConfigFresh(
    project: { openingFieldConfig?: unknown } | null | undefined,
    openingFieldConfigHash?: string,
  ): void {
    const currentHash = computeOpeningFieldConfigHash(project);
    const hasDynamic = getDynamicOpeningFields(project).length > 0;
    if (openingFieldConfigHash !== undefined) {
      if (openingFieldConfigHash !== currentHash) {
        throw new ConflictException({
          error: '项目唱标字段配置已更新，请刷新页面核对并补充填写后再提交',
          code: 'OPENING_FIELD_CONFIG_CHANGED',
        });
      }
      return;
    }
    if (hasDynamic) {
      throw new ConflictException({
        error: '项目唱标字段配置已更新，请刷新页面核对并补充填写后再提交',
        code: 'OPENING_FIELD_CONFIG_CHANGED',
      });
    }
  }

  /** dual-v3 投递（Task4）：P7 验签 → CAS 版本快照 → outbox */
  private async submitBidV3(
    supplierId: string,
    projectId: string,
    data: BidSubmissionData,
    ip?: string | null,
  ) {
    // 防陈旧配置前置快速失败：在验签与 MinIO 备份暂存之前先检一次，避免陈旧表单做无用备份
    const preProject = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { openingFieldConfig: true } });
    this.assertOpeningFieldConfigFresh(preProject, data.openingFieldConfigHash);

    const op = await this.prisma.caOperation.findUnique({ where: { id: data.operationId! } });
    if (!op || op.subjectId !== supplierId) {
      throw new BadRequestException({ error: '操作不存在或非本人', code: 'OPERATION_INVALID' });
    }
    if (op.purpose !== 'submit') {
      throw new BadRequestException({ error: `purpose='${op.purpose}' 非 submit`, code: 'PURPOSE_MISMATCH' });
    }

    // 从冻结的 payload 中取出 envelope
    const payload = op.result as { canonical?: string; canonicalSha256?: string } | null;
    if (!payload?.canonical) {
      throw new BadRequestException({ error: '操作尚未冻结信封载荷', code: 'OPERATION_PAYLOAD_REQUIRED' });
    }
    const envelope = JSON.parse(payload.canonical);

    // I2（评审）：操作单次性——PAYLOAD_READY 才可 commit（COMMITTED 重放/FAILED 拒收）
    if (op.status !== 'PAYLOAD_READY') {
      throw new ConflictException({ error: '操作已提交或已失效，请重新发起', code: 'OPERATION_NOT_COMMITTABLE' });
    }

    // I7（评审）：信封 context 与服务端事实交叉校验（P7 签自声明元数据——冻结时逐键比对，
    // 防止「声称 revision=5、实际 revision=1」的矛盾证据长期存档）
    const ctx = (envelope as { context?: Record<string, unknown> })?.context ?? {};
    if (ctx.projectId !== projectId || ctx.supplierId !== supplierId) {
      throw new BadRequestException({ error: '信封 context 与投递上下文不符（projectId/supplierId）', code: 'ENVELOPE_CONTEXT_MISMATCH' });
    }

    // I6（评审）：信封 assetId 归属校验——他人暂存密文不得挂进本信封（v2 assertBidFileAssetsOwnedByUser 同义）
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId }, select: { id: true, name: true, userId: true },
    });
    if (!supplier) throw new BadRequestException({ error: '供应商不存在', code: 'NOT_FOUND' });
    const assetIds = (Object.values((envelope as { files?: Record<string, { assetId?: string }> }).files ?? {})
      .map((e2) => e2?.assetId)).filter((v): v is string => !!v);
    if (assetIds.length > 0) {
      // P3-4（2026-11-20 全链路审查）：补 category 闸——对齐 v2 assertBidFileAssetsOwnedByUser
      //（uploaderId + category='bid_document' 双闸）。原仅查 uploaderId：本人任意类目资产
      //（qualification/他项目 bid_decrypted 明文）可封进信封充标书，证据链一致性缺口。
      const assets = await this.prisma.fileAsset.findMany({
        where: { id: { in: assetIds } }, select: { id: true, uploaderId: true, category: true, originalName: true },
      });
      const foreign = assets.find((a) => a.uploaderId !== supplier.userId);
      const wrongCategory = assets.find((a) => a.category !== 'bid_document');
      if (assets.length !== new Set(assetIds).size || foreign) {
        throw new BadRequestException({ error: '投递文件无权使用（暂存资产不存在或非本司上传）', code: 'FILE_NOT_OWNED' });
      }
      if (wrongCategory) {
        throw new BadRequestException({
          error: '投递文件须引用本项目已上传的加密件，不可引用其他业务文件',
          code: 'INVALID_BID_FILE',
        });
      }
      // 按角色禁压缩包及非 PDF 标书（早于 CA 验签与 MinIO 备份固化，不影响开标补传与存量解密）
      const assetById = new Map(assets.map((a) => [a.id, a]));
      for (const [role, entry] of Object.entries(
        (envelope as { files?: Record<string, { assetId?: string }> }).files ?? {},
      )) {
        const asset = entry?.assetId ? assetById.get(entry.assetId) : undefined;
        assertBidRoleFilenameAllowed(role, asset?.originalName);
      }
    }

    // 查 ACTIVE CA 绑定
    const binding = await this.prisma.supplierCert.findFirst({
      where: { supplierId, bindingStatus: 'ACTIVE', credentialScheme: 'scca-pkcs7' },
      include: { signingCaCertificate: true },
    });
    if (!binding?.signingCaCertificate) {
      throw new BadRequestException({ error: '尚未绑定 CA 证书（U盾），请先在「证书与U盾」页完成绑定后重试', code: 'CA_NOT_BOUND' });
    }

    // CA 验签在事务外
    const verification = await this.caVerificationService!.verifySignature({
      p7B64: data.signP7!,
      expectedToSign: payload.canonical,
      purpose: 'bind',
      expectedSignCert: {
        serialHex: binding.signingCaCertificate.serialHex,
        sha256: binding.signingCaCertificate.sha256Fingerprint,
      },
    });
    if (!verification.ok) {
      throw new BadRequestException({ error: verificationFailedMessage('投标签名', verification.code), code: verification.code });
    }

    // T4（阶段2.5）：未解密备份 staging——C_outer 自暂存对象读取，双钥合账
    // （kself P7+kadmin+adminCertId——平台无钥可解是设计）；事务内固化，失败清理
    type V3Entry4 = NonNullable<DualV3Envelope['files'][keyof DualV3Envelope['files']]>;
    const stagedBackups: StagedBackup[] = [];
    const newlyStagedKeys: string[] = [];
    try {
      for (const [role, entry] of Object.entries(envelope.files ?? {}) as Array<[string, V3Entry4]>) {
        const stagedAsset = await this.prisma.fileAsset.findUnique({ where: { id: entry.assetId } });
        // N12/N13-A（2026-11-20b 复核轮）：首投统一暂存闸——行缺失硬中止（原 continue 短路备份）
        // + 实算 sha 与信封声明交叉校验（原首投无此闸，不符要到开标 pass1 才炸——补传六闸之六对齐）
        assertStagedAssetIntact(role, entry, stagedAsset);
        const staged = await this.bidBackup.stageBackup({
          projectId, supplierId,
          fileRole: role as BackupFileRole,
          fileAssetId: stagedAsset.id,
          sealedPath: stagedAsset.key,
          sourceCopy: {
            sourceKey: stagedAsset.key,
            sha256: stagedAsset.sha256 ?? entry.outerSha256,
            size: stagedAsset.size ?? entry.outerBytes,
          },
          wrappedDek: JSON.stringify({ kself: entry.kself.value, kadmin: entry.kadmin.value, adminCertId: entry.kadmin.adminCertId }),
          plaintextSha256: entry.plainSha256,
        });
        // M-2（2.5 终审裁定，2026-10-15 落地）：v3 备份失败=硬中止投递——
        // 证据链要件不宜 best-effort（v3 无补账路径，缺失=永久缺口仅 verify 报 missing）
        if (!staged) {
          throw new BadRequestException({
            error: `投递文件备份固化失败（${role}）——投递文件证据链要求完整备份，请稍后重试或联系管理员`,
            code: 'BACKUP_REQUIRED',
          });
        }
        stagedBackups.push(staged); newlyStagedKeys.push(staged.backupKey);
      }
    } catch (err) {
      for (const k of newlyStagedKeys) { try { await minioClient.removeObject(MINIO_BUCKET, k); } catch { /* best-effort */ } }
      throw err;
    }

    // 事务：CAS + 版本快照 + 落库（I1：唯一索引冲突映射 409，不裸 500）
    try {
      const result = await this.prisma.$transaction(async (tx) => {
        // P3-2（2026-11-20 全链路审查）：事务内行锁复查 stage/deadline——外层 assertCanSubmitBid
        // 与落库之间隔着大文件 MinIO staging（秒~数十秒），截标/按时开标并发推进会穿透闸门
        //（截标前发起、截标后落库）。FOR UPDATE 锁行后复查，serverSubmittedAt=闸后时点的旧问题一并消除。
        await tx.$queryRaw`SELECT id FROM "BidProject" WHERE id = ${projectId} FOR UPDATE`;
        const freshGate = await tx.bidProject.findUnique({ where: { id: projectId }, select: { stage: true, deadline: true, openingFieldConfig: true } });
        if (!freshGate || (freshGate.stage !== 'DOWNLOAD' && freshGate.stage !== 'SUBMIT')) {
          throw new BadRequestException({ error: '当前项目已进入开标或后续阶段，无法投递', code: 'PROJECT_NOT_SUBMITTING' });
        }
        if (freshGate.deadline && freshGate.deadline.getTime() < Date.now()) {
          throw new BadRequestException({ error: '投标截止时间已过', code: 'DEADLINE_PASSED' });
        }
        // 与 setOpeningFieldConfig 共享 BidProject FOR UPDATE 行锁，事务内复查配置指纹杜绝首投并发窗口
        this.assertOpeningFieldConfigFresh(freshGate, data.openingFieldConfigHash);
        const existing = await tx.supplierBidSubmission.findUnique({
          where: { supplierId_projectId: { supplierId, projectId } },
        });
        if (existing?.status === 'submitted') {
          throw new BadRequestException({ error: '已投递，不可重复投递', code: 'ALREADY_SUBMITTED' });
        }

        const now = new Date();
        // 获取或创建 submission（C2：serverSubmittedAt 审计锚点随递交落列）
        let sub = existing;
        if (!sub) {
          sub = await tx.supplierBidSubmission.create({
            data: { supplierId, projectId, status: 'submitted', submittedAt: now, serverSubmittedAt: now, submittedIp: ip ?? null } as any,
          });
        } else {
          await tx.supplierBidSubmission.update({
            where: { id: sub.id },
            data: { status: 'submitted', submittedAt: now, serverSubmittedAt: now, submittedIp: ip ?? null } as any,
          });
        }

        // CAS：baseRevision 必须匹配（DTO 已补装饰器——whitelist 不再剥落）
        const baseRevision = data.baseRevision ?? sub.revision;
        if (baseRevision !== sub.revision) {
          throw new ConflictException({ error: '版本冲突，请刷新后重试', code: 'REVISION_CONFLICT' });
        }

        const newRev = sub.revision + 1;
        // I7 续：context.revision 须等于即将分配的新版本；submissionId 空串=首投（COMMIT 分配）
        if (ctx.revision !== newRev || (typeof ctx.submissionId === 'string' && ctx.submissionId && ctx.submissionId !== sub.id)) {
          throw new BadRequestException({ error: '信封 context 与投递上下文不符（revision/submissionId）', code: 'ENVELOPE_CONTEXT_MISMATCH' });
        }
        // 版本快照
        await tx.submissionVersion.create({
          data: {
            submissionId: sub.id, revision: newRev,
            envelope: envelope, envelopeHash: payload.canonicalSha256!,
            operationId: data.operationId!,
          },
        });
        // 更新当前行（盲标保密：正式提交时显式清零草稿态明文 customFields，防开标前落库明文残留）
        await tx.supplierBidSubmission.update({
          where: { id: sub.id },
          data: {
            revision: newRev,
            envelope, envelopeVersion: 'dual-v3',
            customFields: Prisma.JsonNull,
          },
        });
        // C2（评审）：BidSupplier 名册写入（v2 同款语义——开标名单/任务板计数/回执编号数据源；
        // 缺名册=投递成功却不被计入已递交）
        // T8（阶段2.5）：名册匹配改 supplierId 主键域——存量行 supplierId 为 null（名册先行、
        // 后补投递关联的历史数据）按 supplierName 兜底命中，防建重复名册行（Review Focus 5）
        const existingBidSupplier = await tx.bidSupplier.findFirst({
          where: { projectId, OR: [{ supplierId }, { supplierName: supplier.name, supplierId: null }] },
        });
        let receiptNo = existingBidSupplier?.receiptNo ?? null;
        if (existingBidSupplier) {
          // #101：名册行先于投递存在——无号时补生成；有号不动（幂等，同 v2 轨口径）
          const patch: { supplierId: string; submitStatus: string; encryptStatus: string; receiptNo?: string } = {
            supplierId, submitStatus: '已提交', encryptStatus: '双层信封已验签',
          };
          if (!receiptNo) patch.receiptNo = receiptNo = await this.nextBidReceiptNo(tx, now);
          await tx.bidSupplier.update({ where: { id: existingBidSupplier.id }, data: patch });
        } else {
          // T8：receiptNo 撞号查重重生成（≤3 次——同日随机三位数碰撞窗口收敛）
          receiptNo = await this.nextBidReceiptNo(tx, now);
          await tx.bidSupplier.create({
            data: {
              projectId, supplierId, supplierName: supplier.name,
              downloadStatus: '已下载', submitStatus: '已提交',
              encryptStatus: '双层信封已验签', receiptNo,
            },
          });
        }
        // T4：未解密备份固化（事务内，幂等 upsert——版本维度键）
        for (const staged of stagedBackups) {
          await this.bidBackup.persistBackup(tx, staged, {
            projectId, supplierId, receiptNo,
            submittedAt: now, backupSource: 'submission',
            cryptoVersion: 'dual-envelope-v3',
            submissionId: sub.id, revision: newRev,
          });
        }
        // Outbox
        await tx.outbox.create({
          data: { topic: 'bid.submitted.v3', payload: { projectId, submissionId: sub.id, revision: newRev, operationId: data.operationId! } as any },
        });
        // I2：操作 CAS commit（PAYLOAD_READY→COMMITTED 单次——重放 count=0 即 409）
        const commit = await tx.caOperation.updateMany({
          where: { id: data.operationId!, status: 'PAYLOAD_READY' },
          data: { status: 'COMMITTED', result: { success: true, submissionId: sub.id, revision: newRev } as any },
        });
        if (commit.count === 0) {
          throw new ConflictException({ error: '操作已被提交，请重新发起', code: 'OPERATION_NOT_COMMITTABLE' });
        }
        return { submissionId: sub.id, revision: newRev };
      });
      return result;
    } catch (err: any) {
      for (const k of newlyStagedKeys) { try { await minioClient.removeObject(MINIO_BUCKET, k); } catch { /* best-effort */ } }
      // I1：并发撞 SubmissionVersion 唯一索引（submissionId+revision）→ 409 语义，非 P2002 裸 500
      if (err?.code === 'P2002') {
        throw new ConflictException({ error: '版本冲突，请刷新后重试', code: 'REVISION_CONFLICT' });
      }
      throw err;
    }
  }

  /* 供应商解内层（dual-v2）—— opening-package + decrypt-upload */

  /**
   * 供应商取开标解密包：C_inner 下载凭证 + K_self（U盾解 DEK_S）+ sealedFields（U盾解 DEK_F）
   * + 窗口状态。门控（同 decryptSupplier/T12 口径）：成员（BidSupplier 存在）+ OPENING + 会话存在
   * + 窗口开未暂停 + 外层已解（outerDecryptedAt/innerAssets 非空）。
   * 成功即幂等写 packageFetchedAt（条件更新，已有不重复写——§5.5 归因矩阵的取包事实锚点）。
   */
  async getOpeningPackage(supplierId: string, projectId: string) {
    const bidSupplier = await this.prisma.bidSupplier.findFirst({ where: { projectId, supplierId } });
    if (!bidSupplier) {
      throw new ForbiddenException({ error: '未参与该项目，无权获取开标解密包', code: 'NOT_PROJECT_MEMBER' });
    }
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (project.stage !== 'OPENING') {
      throw new BadRequestException({ error: '项目不在开标阶段，无法获取解密包', code: 'PROJECT_NOT_OPENING' });
    }
    const session = await this.prisma.bidOpeningSession.findUnique({ where: { projectId } });
    if (!session) {
      throw new BadRequestException({ error: '开标尚未启动，无法获取解密包', code: 'OPENING_NOT_STARTED' });
    }
    if (session.pausedAt) {
      throw new BadRequestException({ error: '开标已暂停，解密操作暂时禁止', code: 'OPENING_PAUSED' });
    }
    const now = new Date();
    if (now < session.decryptWindowStart) {
      throw new BadRequestException({ error: '解密窗口尚未开启', code: 'DECRYPT_WINDOW_NOT_OPEN' });
    }
    if (now > session.decryptWindowEnd) {
      throw new BadRequestException({ error: '解密窗口已关闭', code: 'DECRYPT_WINDOW_CLOSED' });
    }

    // ── A-109a 签到 quorum 闸门（窗口校验后）：已签到且已递交不足法定家数 → 禁止进入解密 ──
    await assertDecryptCheckInQuorum(this.prisma, projectId);

    const submission = await this.prisma.supplierBidSubmission.findUnique({
      where: { supplierId_projectId: { supplierId, projectId } },
    });
    if (!submission || submission.status !== 'submitted') {
      throw new BadRequestException({ error: '供应商未投递，没有可解密的文件', code: 'NO_SUBMISSION' });
    }
    const track = resolveEnvelopeVersion(submission); // Task13：读端统一分派
    const isV3 = track === 'dual-v3';
    if (track === 'legacy') {
      throw new BadRequestException({ error: '该供应商采用单层加密（历史投递方式），无解密包', code: 'NOT_DUAL_TRACK' });
    }
    if (!submission.outerDecryptedAt || !submission.innerAssets) {
      throw new BadRequestException({ error: '外层尚未解密，解密包未就绪', code: 'OUTER_NOT_DECRYPTED' });
    }
    const envelope = (submission.envelope ?? null) as DualEnvelope | null;
    if (!envelope?.files || !envelope.sealedFields) {
      throw new BadRequestException({ error: '信封缺失，无法组装解密包', code: 'ENVELOPE_MISSING' });
    }

    const innerEntries = (Object.entries(submission.innerAssets as Record<string, unknown>))
      .filter(([, assetId]) => !!assetId) as Array<[EnvelopeRole, string]>;
    if (innerEntries.length === 0) {
      throw new BadRequestException({ error: '外层尚未解密，解密包未就绪', code: 'OUTER_NOT_DECRYPTED' });
    }

    // ── dual-v3 取包（Task9）：kself=P7 值+recipientCertFingerprint；锚点=innerSha256 交叉 ──
    if (isV3) {
      const env = envelope as unknown as DualV3Envelope;
      const versionRow = await this.prisma.submissionVersion.findUnique({
        where: { submissionId_revision: { submissionId: submission.id, revision: submission.revision } },
        select: { envelopeHash: true },
      });
      const v3Files: Array<{ role: EnvelopeRole; innerAsset: string; downloadUrl: string; innerSha256: string; innerBytes: number; kself: { format: string; recipientCertFingerprint: string; value: string } }> = [];
      for (const [role, assetId] of innerEntries) {
        const asset = await this.prisma.fileAsset.findUnique({ where: { id: assetId } });
        if (!asset) {
          throw new BadRequestException({ error: `解密包文件记录缺失: ${assetId}`, code: 'FILE_RECORD_MISSING' });
        }
        const entry = env.files[role];
        // C_inner 锚点交叉：解密包资产哈希须等于信封签名覆盖的 innerSha256（防解密产物调包）
        if (!entry || entry.innerSha256 !== asset.sha256) {
          throw new BadRequestException({ error: `${role} 内层密文锚点与信封签名值不一致`, code: 'ENVELOPE_MISSING' });
        }
        v3Files.push({
          role, innerAsset: assetId, downloadUrl: `/api/upload/files/${assetId}`,
          innerSha256: asset.sha256, innerBytes: asset.size,
          kself: { format: entry.kself.format, recipientCertFingerprint: entry.kself.recipientCertFingerprint, value: entry.kself.value },
        });
      }
      // 归因锚点：首次取包时间（幂等——已有不重复写；§5.5 判定矩阵依赖「已持有 C_inner+K_self」事实）
      if (!submission.packageFetchedAt) {
        await this.prisma.supplierBidSubmission.updateMany({
          where: { supplierId, projectId, packageFetchedAt: null },
          data: { packageFetchedAt: new Date() },
        });
      }
      return {
        windowEnd: session.decryptWindowEnd,
        paused: !!session.pausedAt,
        revision: submission.revision,
        envelopeDigest: versionRow?.envelopeHash ?? null,
        openingSessionId: session.id,
        files: v3Files,
        sealedFields: env.sealedFields, // SM4 密文 + kself P7（U盾解 DEK_F 揭示 F+nonce）
      };
    }

    const files: Array<{ role: EnvelopeRole; assetId: string; downloadUrl: string; ciphertextSha256: string }> = [];
    const kselfByRole: Record<string, string> = {};
    for (const [role, assetId] of innerEntries) {
      const asset = await this.prisma.fileAsset.findUnique({ where: { id: assetId } });
      if (!asset) {
        throw new BadRequestException({ error: `解密包文件记录缺失: ${assetId}`, code: 'FILE_RECORD_MISSING' });
      }
      // ciphertextSha256 = C_inner 密文哈希（密封核验锚点：供应商下载后本地重算比对，确认密封未被调包）
      files.push({ role, assetId, downloadUrl: `/api/upload/files/${assetId}`, ciphertextSha256: asset.sha256 });
      const entry = envelope.files[role];
      if (entry?.kself) kselfByRole[role] = entry.kself;
    }

    // 归因锚点：首次取包时间（幂等——已有不重复写；§5.5 判定矩阵依赖「已持有 C_inner+K_self」事实）
    if (!submission.packageFetchedAt) {
      await this.prisma.supplierBidSubmission.updateMany({
        where: { supplierId, projectId, packageFetchedAt: null },
        data: { packageFetchedAt: new Date() },
      });
    }

    return {
      windowEnd: session.decryptWindowEnd,
      paused: !!session.pausedAt,
      files,
      kselfByRole,
      sealedFields: envelope.sealedFields, // 原样：cipher+kself（+fieldsSha256）——供应商 U盾解 DEK_F 揭示 F+nonce
    };
  }

  private async computeDecryptFileSha256(file: DecryptUploadFile): Promise<string> {
    if (Buffer.isBuffer(file)) {
      return crypto.createHash('sha256').update(file).digest('hex');
    }
    const hash = crypto.createHash('sha256');
    for await (const chunk of createReadStream(file.path, { highWaterMark: DECRYPT_STREAM_HWM })) {
      hash.update(chunk as Buffer);
    }
    return hash.digest('hex');
  }

  /**
   * 供应商解内层上传（dual-v2/v3）：上传各角色解密明文 + F+nonce 承诺揭示。
   * 三段式同 bid.service.decryptSupplier：
   *   ① 请求形状门（claim 前 400：MISSING_FILES/INVALID_FIELDS/MISSING_NONCE——不占 RUNNING、无楔子）
   *   ② 原子抢占 PENDING→RUNNING（并发双击只成一笔；60s 崩溃接管）
   *   ③ 事务外内容级双闸（顺序短路：先逐文件原生流式 sha256 明文存证闸（含信封签名值交叉比对），后 fieldsCommit）
   *   ④ 短事务终局：明文资产（bid_decrypted，直接复用已算 sha256）+ decryptedAssets/decryptedPrice + 开标记录预填 + 监督日志
   * 内容级闸失败 → DANGER+EXCEPTION+归因 UNKNOWN（密文损坏/错钥/篡改不可自动区分）；
   * 平台侧异常（文件引用缺失/记录缺失/存储失败）→ 归因 PLATFORM（§5.5）；
   * 终局事务等未预期异常（<55s 窗口内）→ 回滚 RUNNING→PENDING 允许供应商立即重试，不误踩 60s 崩溃接管。
   * 上传明文只落 bid_decrypted 对象，绝不覆写 C_outer/C_inner。
   */
  async decryptUpload(
    supplierId: string,
    projectId: string,
    files: Partial<Record<EnvelopeRole, DecryptUploadFile>>,
    fieldsJson: string,
    nonce: string,
    v3Proof?: { operationId?: string; signatureFormat?: string; signP7?: string },
  ) {
    // ① 门控（同 decryptSupplier/opening-package 口径）
    const bidSupplier = await this.prisma.bidSupplier.findFirst({ where: { projectId, supplierId } });
    if (!bidSupplier) {
      throw new ForbiddenException({ error: '未参与该项目，无权解密上传', code: 'NOT_PROJECT_MEMBER' });
    }
    if (bidSupplier.decryptStatus === 'SUCCESS') {
      throw new BadRequestException({ error: '已解密成功，无需重复解密', code: 'ALREADY_DECRYPTED' });
    }
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (!project || project.stage !== 'OPENING') {
      throw new BadRequestException({ error: '项目不在开标阶段，无法解密', code: 'PROJECT_NOT_OPENING' });
    }
    const session = await this.prisma.bidOpeningSession.findUnique({ where: { projectId } });
    if (!session) {
      throw new BadRequestException({ error: '开标尚未启动，无法解密', code: 'OPENING_NOT_STARTED' });
    }
    if (session.pausedAt) {
      throw new BadRequestException({ error: '开标已暂停，解密操作暂时禁止', code: 'OPENING_PAUSED' });
    }
    const now = new Date();
    if (now < session.decryptWindowStart) {
      throw new BadRequestException({ error: '解密窗口尚未开启', code: 'DECRYPT_WINDOW_NOT_OPEN' });
    }
    if (now > session.decryptWindowEnd) {
      throw new BadRequestException({ error: '解密窗口已关闭', code: 'DECRYPT_WINDOW_CLOSED' });
    }

    // ── A-109a 签到 quorum 闸门（窗口校验后）：已签到且已递交不足法定家数 → 禁止进入解密 ──
    await assertDecryptCheckInQuorum(this.prisma, projectId);

    const submission = await this.prisma.supplierBidSubmission.findUnique({
      where: { supplierId_projectId: { supplierId, projectId } },
    });
    if (!submission || submission.status !== 'submitted') {
      throw new BadRequestException({ error: '供应商未投递，没有可解密的文件', code: 'NO_SUBMISSION' });
    }
    const track = resolveEnvelopeVersion(submission); // Task13：读端统一分派
    const isV3 = track === 'dual-v3';
    if (track === 'legacy') {
      throw new BadRequestException({ error: '该供应商采用单层加密（历史投递方式），请走主持端解密通道', code: 'NOT_DUAL_TRACK' });
    }
    if (!submission.outerDecryptedAt || !submission.innerAssets) {
      throw new BadRequestException({ error: '外层尚未解密，无法进行内层解密上传', code: 'OUTER_NOT_DECRYPTED' });
    }
    const envelope = (submission.envelope ?? null) as DualEnvelope | null;
    if (!envelope?.files || !envelope.fieldsCommit) {
      throw new BadRequestException({ error: '信封缺失或承诺缺失，无法校验解密上传', code: 'ENVELOPE_MISSING' });
    }
    const supplier = await this.prisma.supplier.findUnique({ where: { id: supplierId }, select: { userId: true } });
    if (!supplier) throw new BadRequestException({ error: '供应商信息不存在', code: 'SUPPLIER_NOT_FOUND' });

    // 请求形状在领取处理任务前校验；无效请求返回 400，避免留下 RUNNING 状态。
    const innerEntries = (Object.entries(submission.innerAssets as Record<string, unknown>))
      .filter(([, assetId]) => !!assetId) as Array<[EnvelopeRole, string]>;
    if (innerEntries.length === 0) {
      // outerDecryptedAt 已置但归属链为空——平台侧异常，包未就绪（同 getOpeningPackage 口径）
      throw new BadRequestException({ error: '外层尚未解密，解密包未就绪', code: 'OUTER_NOT_DECRYPTED' });
    }
    const missingRoles = innerEntries
      .filter(([role]) => !files[role] || files[role]!.length === 0)
      .map(([role]) => role);
    if (missingRoles.length > 0) {
      throw new BadRequestException({ error: `缺少角色解密明文：${missingRoles.join('、')}`, code: 'MISSING_FILES' });
    }
    if (!nonce) {
      throw new BadRequestException({ error: '缺少 nonce（唱标字段承诺随机数）', code: 'MISSING_NONCE' });
    }
    let fields: SealedFields;
    try {
      const parsed = JSON.parse(fieldsJson);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad fields');
      fields = parsed as SealedFields;
    } catch {
      throw new BadRequestException({ error: '唱标字段承诺格式无效（fieldsJson 缺失或解析失败）', code: 'INVALID_FIELDS' });
    }

    let pendingProofOpId: string | null = null; // 证明操作 id——终局事务成后烧（T8 后移）
    // ── SCCA dual-v3 解密证明（Task9）：claim 前验证——失败 400 不留 RUNNING 楔子。
    //    canonical 绑定 openingSessionId/revision/每 role 明文摘要(fieldsCommit/
    //    plainSha256ByRole 均为信封签名覆盖值)——供应商以盾 P7 证明「本人解密本版内容」。 ──
    let decryptProof: { algorithm: string; signature: string; certSn: string; evidenceId: string | null; verifiedAt: string } | null = null;
    if (isV3 && v3Proof?.operationId && v3Proof?.signatureFormat === 'scca-pkcs7-base64' && v3Proof?.signP7) {
      const op = await this.prisma.caOperation.findUnique({ where: { id: v3Proof.operationId } });
      if (!op || op.subjectId !== supplierId) {
        throw new BadRequestException({ error: '操作不存在或非本人', code: 'OPERATION_INVALID' });
      }
      if (op.purpose !== 'decrypt-upload') {
        throw new BadRequestException({ error: `purpose='${op.purpose}' 非 decrypt-upload`, code: 'PURPOSE_MISMATCH' });
      }
      if (op.status !== 'PAYLOAD_READY') {
        throw new ConflictException({ error: '操作已提交或已失效，请重新发起', code: 'OPERATION_NOT_COMMITTABLE' });
      }
      const binding = await this.prisma.supplierCert.findFirst({
        where: { supplierId, bindingStatus: 'ACTIVE', credentialScheme: 'scca-pkcs7' },
        include: { signingCaCertificate: true },
      });
      if (!binding?.signingCaCertificate) {
        throw new BadRequestException({ error: '尚未绑定 CA 证书（U盾），请先在「证书与U盾」页完成绑定后重试', code: 'CA_NOT_BOUND' });
      }
      const env3 = envelope as unknown as DualV3Envelope;
      const plainSha256ByRole: Record<string, string> = {};
      for (const [role] of innerEntries) {
        const entry = env3.files[role];
        if (entry) plainSha256ByRole[role] = entry.plainSha256;
      }
      const proofCanonical = canonicalJson({
        version: 1,
        purpose: 'decrypt-upload',
        openingSessionId: session.id,
        revision: submission.revision,
        plainSha256ByRole,
        fieldsCommit: envelope.fieldsCommit,
      });
      const verification = await this.caVerificationService!.verifySignature({
        p7B64: v3Proof.signP7,
        expectedToSign: proofCanonical,
        purpose: 'bind',
        expectedSignCert: {
          serialHex: binding.signingCaCertificate.serialHex,
          sha256: binding.signingCaCertificate.sha256Fingerprint,
        },
      });
      if (!verification.ok) {
        throw new BadRequestException({ error: verificationFailedMessage('解密证明的签名', verification.code), code: 'DECRYPT_PROOF_INVALID' });
      }
      decryptProof = {
        algorithm: 'scca-pkcs7-base64', signature: v3Proof.signP7,
        certSn: binding.certSn, evidenceId: verification.evidenceId ?? null,
        verifiedAt: new Date().toISOString(),
      };
      // I2：CAS commit 移至终局事务后（T8——DANGER 终局也是业务完成，留 PAYLOAD_READY
      // 供「重置解密机会」重试路径复用证明操作）
      pendingProofOpId = v3Proof.operationId;
    }

    // 原子抢占（PENDING→RUNNING；并发第二笔 count=0）
    const claim = await this.prisma.bidSupplier.updateMany({
      where: { id: bidSupplier.id, decryptStatus: 'PENDING' },
      data: { decryptStatus: 'RUNNING' },
    });
    if (claim.count === 0) {
      const fresh = await this.prisma.bidSupplier.findUnique({
        where: { id: bidSupplier.id },
        select: { decryptStatus: true, updatedAt: true },
      });
      if (fresh?.decryptStatus === 'SUCCESS') {
        throw new BadRequestException({ error: '已解密成功，无需重复解密', code: 'ALREADY_DECRYPTED' });
      }
      if (fresh?.decryptStatus === 'RUNNING') {
        // 崩溃接管：RUNNING 停滞超 60s（进程崩溃/外部 IO 卡死遗留）方可重占（同 decryptSupplier 口径）
        const takeover = await this.prisma.bidSupplier.updateMany({
          where: { id: bidSupplier.id, decryptStatus: 'RUNNING', updatedAt: { lt: new Date(Date.now() - 60_000) } },
          data: { decryptStatus: 'RUNNING' },
        });
        if (takeover.count === 0) {
          throw new ConflictException({ error: `该供应商${bidDocumentLabel(project.procurementMethod)}正在解密中，请勿重复提交`, code: 'DECRYPT_ALREADY_IN_FLIGHT' });
        }
      } else {
        throw new ConflictException({
          error: fresh?.decryptStatus === 'DANGER'
            ? `该供应商${bidDocumentLabel(project.procurementMethod)}已定性为解密异常，无需重复操作`
            : `该供应商${bidDocumentLabel(project.procurementMethod)}正在解密中，请勿重复提交`,
          code: 'DECRYPT_ALREADY_IN_FLIGHT',
        });
      }
    }

    // ② 事务外内容级双闸校验 + 终局事务（抢占 RUNNING 后全程受异常回滚守卫，
    // 终局事务因 P2028 等未预期异常回滚时，在 <55s 窗口内把 RUNNING 退回 PENDING，
    // 避免供应商被楔死 60s；正常内容校验失败落 DANGER 事务成功提交，不进 catch）。
    const claimStartMs = Date.now();
    let gateError: string | null = null;
    let gateAttribution: 'UNKNOWN' | 'PLATFORM' = 'UNKNOWN';
    let outcome: 'DANGER' | 'SUCCESS' = 'SUCCESS';
    let successSupervisionResult = '供应商解密成功，等待供应商确认唱标信息';
    let successSupervisionRiskFlag = '无';
    let finalState: any = null;
    const uploaded: Array<{ role: EnvelopeRole; file: DecryptUploadFile; size: number; sha256: string }> = [];

    try {
      if (isV3) {
        // ── dual-v3 内容闸（Task9）：快照交叉 + C_inner 锚点交叉 + 明文哈希 + V3 fieldsCommit ──
        const env3 = envelope as unknown as DualV3Envelope;
        // 快照交叉：submission.envelope 须与 SubmissionVersion 冻结快照一致（防投递后行内篡改）
        const versionRow = await this.prisma.submissionVersion.findUnique({
          where: { submissionId_revision: { submissionId: submission.id, revision: submission.revision } },
        });
        if (!versionRow) {
          gateError = '版本快照缺失，无法校验解密上传';
          gateAttribution = 'PLATFORM';
        } else if (JSON.stringify(versionRow.envelope) !== JSON.stringify(envelope)) {
          gateError = '信封与版本快照不一致（疑似行内篡改）';
        } else {
          for (const [role] of innerEntries) {
            const file = files[role]!;
            const entry = env3.files[role];
            if (!entry) {
              gateError = `信封缺少 ${role} 密封件条目`;
              break;
            }
            // C_inner 锚点交叉：解密包资产哈希 == 信封签名覆盖的 innerSha256（防解密产物调包）
            const innerAssetId = (submission.innerAssets as Record<string, string>)[role];
            const innerAsset = innerAssetId
              ? await this.prisma.fileAsset.findUnique({ where: { id: innerAssetId }, select: { sha256: true } })
              : null;
            if (!innerAsset) {
              gateError = `缺少 ${role} 内层密文资产记录，无法交叉校验`;
              gateAttribution = 'PLATFORM';
              break;
            }
            if (innerAsset.sha256 !== entry.innerSha256) {
              gateError = `${role} 内层密文锚点与信封签名值交叉比对不符（疑似解密产物被调包）`;
              break; // UNKNOWN
            }
            const actualSha = await this.computeDecryptFileSha256(file);
            if (actualSha !== entry.plainSha256) {
              gateError = `${bidDocumentLabel(project.procurementMethod)}完整性校验失败：SHA-256 不匹配（疑似篡改或损坏）`;
              break; // UNKNOWN
            }
            uploaded.push({
              role,
              file,
              size: Buffer.isBuffer(file) ? file.length : file.size,
              sha256: actualSha,
            });
          }
          if (!gateError) {
            const commit = await computeV3FieldsCommit(fields as unknown as V3Fields, nonce);
            if (commit !== envelope.fieldsCommit) {
              gateError = '唱标字段承诺校验失败（fieldsCommit 不匹配，疑似篡改报价字段或重放 nonce）';
            }
          }
        }
      } else {
        for (const [role] of innerEntries) {
          const file = files[role]!;
          const refAssetId = (submission as any)[DUAL_ROLE_ASSET_KEY[role]] as string | null;
          if (!refAssetId) {
            gateError = `缺少 ${role} 原始文件引用，无法校验明文`;
            gateAttribution = 'PLATFORM';
            break;
          }
          const anchor = await this.prisma.fileAsset.findUnique({ where: { id: refAssetId } });
          if (!anchor?.sha256) {
            gateError = '原始文件记录缺失，无法校验明文';
            gateAttribution = 'PLATFORM';
            break;
          }
          // 纵深交叉比对：锚点须与签名覆盖的 envelope.files[role].sha256 一致——防锚点被替换
          const entry = envelope.files[role];
          if (!entry || entry.sha256 !== anchor.sha256) {
            gateError = `${bidDocumentLabel(project.procurementMethod)}锚点与信封签名值交叉比对不符（疑似锚点被替换）`;
            break; // UNKNOWN
          }
          const actualSha = await this.computeDecryptFileSha256(file);
          if (actualSha !== anchor.sha256) {
            gateError = `${bidDocumentLabel(project.procurementMethod)}完整性校验失败：SHA-256 不匹配（疑似篡改或损坏）`;
            break; // UNKNOWN
          }
          uploaded.push({
            role,
            file,
            size: Buffer.isBuffer(file) ? file.length : file.size,
            sha256: actualSha,
          });
        }
      }
      if (!isV3 && !gateError && !(await this.dualEnvelope.verifyFieldsCommit(fields, nonce, envelope.fieldsCommit))) {
        gateError = '唱标字段承诺校验失败（fieldsCommit 不匹配，疑似篡改报价字段或重放 nonce）';
      }

      // 闸过才写 MinIO——明文只落 bid_decrypted 前缀，绝不覆写 C_outer/C_inner
      const objectKeyOf = (role: EnvelopeRole) => `bid-decrypted/${projectId}/${bidSupplier.id}/${role}.plain`;
      if (!gateError) {
        for (const { role, file, size } of uploaded) {
          let readStream: ReturnType<typeof createReadStream> | undefined;
          try {
            const body = Buffer.isBuffer(file)
              ? file
              : size === 0
                ? Buffer.alloc(0)
                : attachMinioErrorBridge(
                    (readStream = createReadStream(file.path, { highWaterMark: DECRYPT_STREAM_HWM })),
                  );
            await minioClient.putObject(MINIO_BUCKET, objectKeyOf(role), body, size, {
              'Content-Type': 'application/octet-stream',
            });
          } catch (err) {
            this.logger.error(`decrypt-upload MinIO putObject failed: ${objectKeyOf(role)}`, (err as Error).stack);
            gateError = '文件存储失败，请重试';
            gateAttribution = 'PLATFORM';
            break;
          } finally {
            readStream?.destroy();
          }
        }
      }

      // #150（2026-11-12）：明文资产反显名继承投递原始名——专家端标书获取恒显 technical.plain 的根因修复。
      // 名字源双轨：①外层资产列（dual-v2/legacy 投递写列）②信封 files[role].assetId（dual-v3 三列为空、
      // staged C_outer 挂信封，submitBidV3 归属校验同款读法）——上传名=原名+.outer（dual-v3-client.ts:154），
      // 剥尾缀即供应商原始名；C_inner 资产名亦为合成 `${role}.inner` 不可用。
      // 查无资产→回退 role.plain；名字无 .outer 后缀→按原样用（最接近原始名的可用事实）。
      const plainNameByRole = new Map<EnvelopeRole, string>();
      if (!gateError && uploaded.length) {
        const envAssetIdOf = (role: EnvelopeRole) =>
          ((submission.envelope as { files?: Record<string, { assetId?: string }> } | null)?.files?.[role]?.assetId) ?? undefined;
        const idByRole = new Map<EnvelopeRole, string>();
        for (const { role } of uploaded) {
          const colId = (submission as any)[DUAL_ROLE_ASSET_KEY[role]] as string | undefined;
          const id = colId ?? envAssetIdOf(role);
          if (id) idByRole.set(role, id);
        }
        const ids = [...new Set(idByRole.values())];
        const rows = ids.length
          ? await this.prisma.fileAsset.findMany({ where: { id: { in: ids } }, select: { id: true, originalName: true } })
          : [];
        const nameById = new Map(rows.map(r => [r.id, r.originalName]));
        for (const { role } of uploaded) {
          const outerName = idByRole.has(role) ? nameById.get(idByRole.get(role)!) : undefined;
          // 后缀剥离双口径：dual-v3 上传名=原名+.outer（dual-v3-client.ts:154）、dual-v2=原名+.enc
          // （submitBid :2376 剥离先例）；剥后空串（病态名恰为裸后缀）回退合成名
          const stripped = outerName?.endsWith('.outer') ? outerName.slice(0, -'.outer'.length)
            : outerName?.endsWith('.enc') ? outerName.slice(0, -'.enc'.length)
            : outerName;
          plainNameByRole.set(role, stripped || `${role}.plain`);
        }
      }

      // ③ 短事务终局写入（DB 状态+归属链+唱标预填+监督日志；WS 全部后置）
      // 2026-12-13（P0-3）：事务内直接复用已算 sha256，禁止在事务内重算哈希导致 P2028 超时。
      outcome = gateError ? ('DANGER' as const) : ('SUCCESS' as const);
      // 2026-12-14：区分存量旧信封（fields 无 customFields 键）与新提交（fields 含 customFields 键）：
      // 普通对象按项目配置清洗并采集异常；非普通对象（null/数组/原始值）视为畸形新提交——
      // 不触发误判 DANGER（fieldsCommit 已过），但保持只读锁（落 {}）并在 DB 与 WS 监督日志记 riskFlag='中'。
      const rawCustomFields = (fields as unknown as V3Fields).customFields;
      const hasCustomFieldsKey =
        !gateError
        && Object.prototype.hasOwnProperty.call(fields, 'customFields')
        && rawCustomFields !== undefined;
      let revealedCustom: { values: Record<string, string>; anomalies: string[] } | null = null;
      if (hasCustomFieldsKey) {
        const resolvedFields = resolveOpeningFieldConfig(project).fields;
        if (rawCustomFields !== null && typeof rawCustomFields === 'object' && !Array.isArray(rawCustomFields)) {
          revealedCustom = sanitizeRevealedCustomFields(resolvedFields, rawCustomFields);
        } else {
          const base = sanitizeRevealedCustomFields(resolvedFields, {});
          revealedCustom = {
            values: {},
            anomalies: ['附加唱标项数据格式无效，已忽略', ...base.anomalies],
          };
        }
      }
      const baseSuccessSupervisionResult = decryptProof
        ? `供应商解密成功（P7 证明已验：certSn=${decryptProof.certSn}），等待供应商确认唱标信息`
        : '供应商解密成功，等待供应商确认唱标信息';
      successSupervisionResult = revealedCustom && revealedCustom.anomalies.length > 0
        ? `${baseSuccessSupervisionResult}；附加唱标项异常：${revealedCustom.anomalies.join('；')}`
        : baseSuccessSupervisionResult;
      successSupervisionRiskFlag = revealedCustom && revealedCustom.anomalies.length > 0 ? '中' : '无';

      await this.prisma.$transaction(async (tx) => {
        if (outcome === 'DANGER') {
          await tx.bidSupplier.update({
            where: { id: bidSupplier.id },
            data: {
              decryptStatus: 'DANGER', confirmStatus: 'EXCEPTION',
              decryptError: gateError!, dangerAttribution: gateAttribution,
            },
          });
          await tx.bidSupervisionLog.create({
            data: {
              projectId, time: new Date(), role: '系统', target: bidSupplier.supplierName,
              action: `${bidDocumentLabel(project.procurementMethod)}解密`, result: `解密异常：${gateError}`, riskFlag: '高风险',
            },
          });
        } else {
          const decryptedAssets: Record<string, string> = {};
          for (const { role, size, sha256 } of uploaded) {
            // objectKey 确定性（project+bidSupplier+role）——DANGER 后「重置解密机会」重试会复用同 key：
            // upsert 而非裸 create，否则撞 key @unique（P2002）令终局事务整体回滚、供应商卡 RUNNING
            const asset = await tx.fileAsset.upsert({
              where: { key: objectKeyOf(role) },
              create: {
                key: objectKeyOf(role),
                // #150：继承投递原始名（剥 .outer）——专家端反显/证据链用；回退合成名
                originalName: plainNameByRole.get(role) ?? `${role}.plain`,
                mimeType: 'application/octet-stream',
                size,
                sha256, // 明文哈希（事务外原生流式实算，直接复用）
                category: 'bid_decrypted',
                clientEncrypted: false,
                encrypted: false,
                uploaderId: supplier.userId,
              },
              update: {
                // #150：update 分支同刷 originalName——DANGER 后「重置解密机会」重试复用同 key，
                // 不刷则修复前入库的旧错名（technical.plain）永久残留
                originalName: plainNameByRole.get(role) ?? `${role}.plain`,
                size,
                sha256,
                uploaderId: supplier.userId,
              },
            });
            decryptedAssets[role] = asset.id;
          }
          await tx.supplierBidSubmission.update({
            where: { supplierId_projectId: { supplierId, projectId } },
            data: {
              decryptedAssets: decryptedAssets as unknown as Prisma.InputJsonValue,
              decryptedPrice: fields.price, // 已经 fieldsCommit 承诺验证（防开标时改价）
              // 2026-10-15 唱标对比卡优化：投递侧工期/质量回填（承诺验证后的权威值）——
              // 此前 dual 轨只回填价格，工期/质量读明文列恒空（确认卡「工期（投递）—」+mismatch 失效）
              deliveryPeriod: fields.deliveryPeriod ?? null,
              qualityCommitment: fields.qualityCommitment ?? null,
              // 2026-12-14：新信封含 customFields 时落非 null 对象（含 {}），作为主持端只读保护权威标记；
              // 存量旧信封（fields 无 customFields）不写此列，保留 null 触发主持人回退手录。
              ...(revealedCustom
                ? { customFields: revealedCustom.values as unknown as Prisma.InputJsonValue }
                : {}),
            },
          });
          // 唱标预填（旧轨 decryptSupplier 同款 recordData 形状——唱标表/供应商确认流无感衔接；
          // bondStatus 留空由主持人判定）。amount=fields.price（万元，fieldsCommit 承诺验证口径）。
          const recordData = {
            supplierName: bidSupplier.supplierName,
            amount: fields.price,
            // 单位戳：dual-v3 字段自带 amountUnit:'万元'（承诺域内显式）；dual-v2 回退硬编码
            // 万元裸数字（读端优先取本列）
            amountUnit: (fields as unknown as V3Fields).amountUnit ?? '万元',
            period: fields.deliveryPeriod,
            qualityTarget: fields.qualityCommitment,
            bondStatus: '',
            decryptResult: '解密成功',
            confirmStatus: '待供应商确认',
            ...(revealedCustom
              ? {
                  customFields: Object.keys(revealedCustom.values).length > 0
                    ? (revealedCustom.values as unknown as Prisma.InputJsonValue)
                    : Prisma.JsonNull,
                }
              : {}),
          };
          await tx.bidOpeningRecord.upsert({
            where: { projectId_bidSupplierId: { projectId, bidSupplierId: bidSupplier.id } },
            create: { projectId, ...recordData, bidSupplierId: bidSupplier.id },
            update: recordData,
          });
          await tx.bidSupplier.update({ where: { id: bidSupplier.id }, data: { decryptStatus: 'SUCCESS', decryptedAt: new Date() } });
          await tx.bidSupervisionLog.create({
            data: {
              projectId, time: new Date(), role: '系统', target: bidSupplier.supplierName,
              action: `${bidDocumentLabel(project.procurementMethod)}解密`,
              // dual-v3（Task9）：P7 解密证明验证结论随监督日志留痕（certSn+网关 evidenceId）
              result: successSupervisionResult,
              riskFlag: successSupervisionRiskFlag,
            },
          });
        }
        finalState = await tx.bidSupplier.update({
          where: { id: bidSupplier.id },
          data: { confirmStatus: outcome === 'DANGER' ? 'EXCEPTION' : 'PENDING' },
        });
      });
    } catch (err) {
      if (Date.now() - claimStartMs < DECRYPT_ROLLBACK_GUARD_MS) {
        try {
          await this.prisma.bidSupplier.updateMany({
            where: { id: bidSupplier.id, decryptStatus: 'RUNNING' },
            data: { decryptStatus: 'PENDING' },
          });
        } catch (rbErr) {
          this.logger.warn(`decrypt-upload 异常回滚 RUNNING→PENDING 失败: ${(rbErr as Error).message}`);
        }
      }
      throw err;
    }

    // 终局事务已成：烧证明操作（T8 后移——CAS 单次；count=0 即已被消费 → 409）
    if (pendingProofOpId) {
      const commit = await this.prisma.caOperation.updateMany({
        where: { id: pendingProofOpId, status: 'PAYLOAD_READY' },
        data: { status: 'COMMITTED', result: { success: true, projectId, supplierId, revision: submission.revision } as any },
      });
      if (commit.count === 0) {
        throw new ConflictException({ error: '操作已被提交，请重新发起', code: 'OPERATION_NOT_COMMITTABLE' });
      }
    }

    // WS 事件事务提交后发射（失败不回滚假通知，同 decryptSupplier 模式）
    if (outcome === 'DANGER') {
      this.gateway?.notifyDecryptStatus(projectId, bidSupplier.id, bidSupplier.supplierName, 'DANGER');
      this.gateway?.notifySupervisionLog(projectId, {
        role: '系统', action: `${bidDocumentLabel(project.procurementMethod)}解密`, target: bidSupplier.supplierName,
        result: `解密异常：${gateError}`, riskFlag: '高风险',
      });
      this.gateway?.notifyAnomaly(projectId, {
        type: 'decrypt_failure', supplierId: bidSupplier.id, supplierName: bidSupplier.supplierName,
        detail: gateError!, severity: 'danger',
      });
      // T15/T13 硬前置：失败站内信通知供应商本人（重试/联系主持人路径，fire-and-forget）
      this.notifySupplierDecryptFailure(bidSupplier.supplierId, bidSupplier.supplierName, projectId, gateError!);
    } else {
      this.gateway?.notifyDecryptStatus(projectId, bidSupplier.id, bidSupplier.supplierName, 'SUCCESS');
      // dual 轨唱标自动预填后广播记录更新——主持端唱标总表实时刷新
      // （ decrypt-upload 成功即 §30「向所有投标人公布」时刻，主持端须同步看到唱标行）
      if (outcome === 'SUCCESS') {
        const createdRecord = await this.prisma.bidOpeningRecord.findFirst({
          where: { projectId, bidSupplierId: bidSupplier.id },
          select: { id: true, customFields: true },
        });
        if (createdRecord) {
          this.gateway?.notifyOpeningRecordUpdated(projectId, {
            supplierId: bidSupplier.id,
            supplierName: bidSupplier.supplierName,
            recordId: createdRecord.id,
            customFields: (createdRecord.customFields as Record<string, string> | null) ?? null,
          });
        }
      }
      this.gateway?.notifySupervisionLog(projectId, {
        role: '系统', action: `${bidDocumentLabel(project.procurementMethod)}解密`, target: bidSupplier.supplierName,
        result: successSupervisionResult, riskFlag: successSupervisionRiskFlag,
      });
    }
    // 终局即固化（A）：解密异常(DANGER)即终局态——全体终局则自动固化开标文件包（幂等、不阻塞解密响应）
    void this.bidService.autoHandoverIfDone(projectId, '供应商解密终局');
    return finalState;
  }

  /**
   * 解密失败站内信（T15 硬前置，fire-and-forget，不阻塞解密主流程）：
   * decrypt-upload 落 DANGER 后通知供应商本人——重试/联系主持人路径（与 bid.service 同款口径）。
   */
  private async notifySupplierDecryptFailure(
    supplierId: string | null,
    supplierName: string,
    projectId: string,
    reason: string,
  ) {
    if (!supplierId) return;
    try {
      const [supplier, project] = await Promise.all([
        this.prisma.supplier.findUnique({
          where: { id: supplierId },
          select: { userId: true },
        }),
        this.prisma.bidProject.findUnique({
          where: { id: projectId },
          select: { name: true },
        }),
      ]);
      if (supplier?.userId) {
        // 文案口径（2026-10-29 治理）：项目名入文（此前「您在项目中的」不指名项目），
        // 项目查不到时整段兜底、不内插裸主键
        await this.notificationService.sendToUser(supplier.userId, ['in_app'], {
          type: 'BID_DECRYPT_FAILED',
          title: `投递文件解密异常${project ? `：${project.name}` : ''}`,
          content: `您${project ? `在项目「${project.name}」中` : ''}的投递文件解密失败：${reason}。请联系开标主持人处理或等待重新解密。`,
          link: `/my-bids/${projectId}/opening-hall`,
        });
      }
    } catch {
      /* 通知失败不阻塞解密流程 */
    }
  }

  /**
   * 本人投递报价（元侧展示归一，票 81b 2026-12-10）：双信封行（dual-v2/v3）读开标解密回写的
   * decryptedPrice（万元入库，经 parseAmountToYuan 按单位口径换算——不裸乘）；未解密为 null
   * （密封设计，开标前流标照旧「—」）。旧轨读密封 bidPrice 解封（单位隐含在自由文本，原文直出）。
   * 与 getMyOpeningRecord 的 submittedBidPriceInYuan 同口径。
   */
  private ownSubmittedPrice(
    sub: { bidPrice: string | null; decryptedPrice: string | null; envelopeVersion: string | null } | null | undefined,
  ): number | string | null {
    if (!sub) return null;
    const unit = submissionAmountUnit(sub.envelopeVersion);
    if (unit) {
      return sub.decryptedPrice ? parseAmountToYuan(sub.decryptedPrice, { unitHint: unit }) : null;
    }
    return sub.bidPrice ? openField(sub.bidPrice, process.env.KMS_SECRET!) : null;
  }

  /**
   * 已完成项目：该供应商参与（曾进入候选名单）且项目已完结（ARCHIVED 归档 / ABORTED 流标）的
   * 合作历史。含本人投递状态与中标结果（中标结果取自 assembleOutcomeFacts：评标结果与中标通知书投递）。
   */
  async listCompletedProjects(supplierId: string) {
    const rows = await this.prisma.bidSupplier.findMany({
      where: {
        supplierId,
        project: { stage: { in: ['ARCHIVED', 'ABORTED'] } },
      },
      orderBy: { updatedAt: 'desc' },
      include: {
        project: {
          select: {
            id: true, projectCode: true, name: true, procurementMethod: true,
            stage: true, deadline: true, openTime: true, updatedAt: true,
          },
        },
      },
    });

    // 中标事实（2026-10-23 修复）：此前查 ProcurementRound.awardedSupplierId——该表属 legacy
    // 采购域（projectId 外键引 Project 表），与 BidProject id 零交集，bid 项目恒不命中。
    const outcomeFacts = await this.assembleOutcomeFacts(supplierId, rows.map((r) => r.projectId));

    // 本人有效投递（submitted 状态）——decryptedPrice/envelopeVersion 供「我的报价」双轨取数（81b）
    const subs = await this.prisma.supplierBidSubmission.findMany({
      where: { supplierId, projectId: { in: rows.map((r) => r.projectId) }, status: 'submitted' },
      select: { projectId: true, bidPrice: true, decryptedPrice: true, envelopeVersion: true, submittedAt: true },
    });
    const subMap = new Map(subs.map((x) => [x.projectId, x]));

    return rows.map((r) => {
      const f = outcomeFacts.get(r.projectId);
      const sub = subMap.get(r.projectId);
      const myPrice = f?.myEvalBidPrice ?? this.ownSubmittedPrice(sub);
      return {
        projectId: r.projectId,
        projectCode: r.project.projectCode,
        name: r.project.name,
        procurementMethod: r.project.procurementMethod,
        stage: r.project.stage, // ARCHIVED / ABORTED
        completedAt: r.project.updatedAt,
        // 我的结果：中标 / 已投递未中标 / 未投递（口径同 getMyOutcome）
        outcome: f?.awarded
          ? 'AWARDED'
          : r.project.stage === 'ABORTED'
            ? 'ABORTED'
            : sub || f?.myRank ? 'PARTICIPATED' : 'INVITED',
        // 中标金额（元侧）：本人中标＝本家报价；未中标＝定标中标人里名次最前一家
        awardAmount: f?.winnerBidPrice ?? null,
        awardRoundNo: null, // bid 域无轮次号（契约字段保留，恒 null）
        myBidPrice: myPrice,
        submittedAt: sub?.submittedAt ?? null,
        submitStatus: r.submitStatus,
      };
    });
  }

  /** bid 域中标事实装配（2026-10-23）：评标结果（rank/winner/报价/得分）+ 中标通知书投递。
   *  此前以 ProcurementRound.awardedSupplierId 判「我是否中标」——该表 projectId 外键引 legacy
   *  Project 表，与 BidProject id 空间零交集（实测库内 7 轮全属 legacy 域、bid 模块从不建轮），
   *  bid 项目恒不命中（已完成列表「中标」列因此恒空的潜在缺陷，本次一并修复）。
   *  金额口径（金额链地图）：BidEvaluationResult.bidPrice 为元侧，直显不换算。
   *
   *  键域（2026-12-01，禅道 #81）：两张表的 supplierId 存的是名册行 id（BidSupplier.id）——
   *  结果行取自 aggregateSupplierScores 的名册行、通知书收件人取自结果行（写入见
   *  bid-evaluation-results.service.ts generateEvaluationResults、bid.service.ts deliverAwardLetter）。
   *  登录供应商手里的是 Supplier.id，须先查本人的名册行再比对；此前直接拿 Supplier.id 去比，
   *  真实流程生成的数据恒不命中，没有供应商能显示中标。 */
  private async assembleOutcomeFacts(supplierId: string, projectIds: string[]) {
    const empty = new Map<string, {
      awarded: boolean; myRank: number | null; myScore: number | null;
      myEvalBidPrice: number | null; winnerBidPrice: number | null; myDisqualified: boolean;
    }>();
    if (projectIds.length === 0) return empty;
    const [roster, results, letters] = await Promise.all([
      // 本人在这些项目下的名册行（BidSupplier.supplierId 列才是 Supplier.id）
      this.prisma.bidSupplier.findMany({
        where: { supplierId, projectId: { in: projectIds } },
        select: { id: true },
      }),
      this.prisma.bidEvaluationResult.findMany({
        where: { projectId: { in: projectIds } },
        select: {
          projectId: true, supplierId: true, rank: true,
          disqualified: true, bidPrice: true, averageScore: true,
          // 定标事实（2026-12-08 多家中标）：下面判「我是否中标」要用——这里漏选的话，读到的永远是 undefined
          winner: true,
        },
      }),
      this.prisma.awardLetterDelivery.findMany({
        where: { projectId: { in: projectIds } },
        select: { projectId: true, supplierId: true },
      }),
    ]);
    // 两张表的 supplierId 都是名册行 id：只认落在本人名册行上的行
    const rosterIds = new Set(roster.map((r) => r.id));
    const myLetterRostersByProject = new Map<string, Set<string>>();
    for (const l of letters) {
      if (!rosterIds.has(l.supplierId)) continue;
      const set = myLetterRostersByProject.get(l.projectId) ?? new Set<string>();
      set.add(l.supplierId);
      myLetterRostersByProject.set(l.projectId, set);
    }
    const byProject = new Map<string, typeof results>();
    for (const r of results) {
      const list = byProject.get(r.projectId) ?? [];
      list.push(r);
      byProject.set(r.projectId, list);
    }
    const byRank = (a: { rank: number }, b: { rank: number }) => a.rank - b.rank;
    const facts = empty;
    for (const pid of projectIds) {
      const rows = byProject.get(pid) ?? [];
      // 本人在同一项目可能有多条名册行（BidSupplier 唯一键是 [projectId, supplierName]）：
      // 优先取未废标的中标行，其次是通知书收件行，再其次未废标且名次最好的一条，不依赖数据库返回顺序
      const myRows = rows.filter((r) => rosterIds.has(r.supplierId)).sort(byRank);
      const myLetterRosters = myLetterRostersByProject.get(pid);
      const myWinning =
        myRows.find((r) => r.winner === true && !r.disqualified) ??
        (myLetterRosters ? myRows.find((r) => myLetterRosters.has(r.supplierId)) : undefined) ??
        null;
      const mine = myWinning ?? myRows.find((r) => !r.disqualified) ?? myRows[0] ?? null;
      // 中标人 = 本人名册行收到中标通知书，或本人存在未废标的定标中标行（2026-12-08
      // 多家中标改口径，与 deliverAwardLetter、公示、阳光推送各读端同一判据）。recommended
      // 是「中标候选人」标记（见 getWinnerCount），不等于中标人。
      const awarded = Boolean(myLetterRosters?.size) || myRows.some((r) => r.winner === true && !r.disqualified);
      // 定标中标人里名次最前的一家（并列中标可多家）；结果行都没有中标标记时（存量）回退到
      // 第一名未废标行
      const topWinner =
        rows.filter((r) => r.winner === true && !r.disqualified).sort(byRank)[0] ??
        rows.filter((r) => !r.disqualified).sort(byRank)[0] ??
        null;
      // 中标金额给谁看：本人中标时只取本家的报价——并列中标各家金额不同，不能显示第一名的；
      // 本人没有结果行（仅凭通知书判中标）或本家报价为空时返回 null，不拿同项目别家中标人的报价顶。
      // 未中标时显示的是这个项目的中标金额，取中标人里名次最前的一家。
      const awardRow = awarded ? mine : topWinner;
      facts.set(pid, {
        awarded,
        myRank: mine?.rank ?? null,
        myScore: mine ? Number(mine.averageScore) : null,
        myEvalBidPrice: mine?.bidPrice != null ? Number(mine.bidPrice) : null,
        winnerBidPrice: awardRow?.bidPrice != null ? Number(awardRow.bidPrice) : null,
        myDisqualified: mine?.disqualified ?? false,
      });
    }
    return facts;
  }

  /** 已完结项目「我的结果」（2026-10-23）：详情页结果卡数据源，与 listCompletedProjects 同源。
   *  进行中项目 outcome=null——结果语义仅归档/流标后成立。 */
  async getMyOutcome(supplierId: string, projectId: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: {
        id: true, projectCode: true, name: true, procurementMethod: true,
        stage: true, updatedAt: true, companyId: true,
      },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'PROJECT_NOT_FOUND' });
    await this.assertProjectVisibleToSupplier(project, supplierId); // 公司隔离读闸同口径

    if (project.stage !== 'ARCHIVED' && project.stage !== 'ABORTED') {
      return { stage: project.stage, outcome: null, awardAmount: null, myRank: null, myScore: null, myBidPrice: null, submittedAt: null, submitStatus: null, completedAt: null, disqualified: false };
    }

    const [roster, sub, facts] = await Promise.all([
      this.prisma.bidSupplier.findFirst({
        where: { projectId, supplierId },
        select: { submitStatus: true },
      }),
      this.prisma.supplierBidSubmission.findFirst({
        where: { supplierId, projectId, status: 'submitted' },
        select: { bidPrice: true, decryptedPrice: true, envelopeVersion: true, submittedAt: true },
        orderBy: { submittedAt: 'desc' },
      }),
      this.assembleOutcomeFacts(supplierId, [project.id]),
    ]);
    const f = facts.get(project.id)!;
    return {
      stage: project.stage,
      // 与列表同序：中标 > 流标 > 已投递（含有评标结果）> 受邀；无名册关系（直敲 URL）→ null
      outcome: f.awarded
        ? 'AWARDED'
        : project.stage === 'ABORTED'
          ? 'ABORTED'
          : sub || f.myRank
            ? 'PARTICIPATED'
            : roster
              ? 'INVITED'
              : null,
      // 中标金额（元侧）：本人中标＝本家报价；未中标＝定标中标人里名次最前一家
      awardAmount: f.winnerBidPrice,
      myRank: f.myRank,
      myScore: f.myScore,
      myBidPrice: f.myEvalBidPrice ?? this.ownSubmittedPrice(sub),
      submittedAt: sub?.submittedAt ?? null,
      submitStatus: roster?.submitStatus ?? null,
      completedAt: project.updatedAt,
      disqualified: f.myDisqualified,
    };
  }

  async getMySubmissions(supplierId: string, opts?: { includeFinished?: boolean }) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
      select: { name: true },
    });
    const submissions = await this.prisma.supplierBidSubmission.findMany({
      // B2-2（2026-09-30）：草稿一并返回——草稿仅在供应商显式「保存草稿」时创建（有截止
      // 闸门），此前全滤导致「我的投标」看不到已保存草稿（前端草稿徽标/提示是死代码，
      // 页面显示「暂无投标记录」误导用户以为保存失败）。
      //
      // 阶段口径（2026-10-23 重叠修复）：默认全阶段（异议页依赖归档后仍能关联项目提
      // 异议——objections/page.tsx 注释明示）；「我的投标 · 进行中」视图传
      // includeFinished=false 排除 ARCHIVED/ABORTED（归口「已完成/合作历史」，防双列）。
      where: {
        supplierId,
        ...(opts?.includeFinished === false ? { project: { stage: { notIn: ['ARCHIVED', 'ABORTED'] } } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      // 整行展开回给供应商——submittedIp 是内部管理面字段，查询层剔除（IP 不对供应商透出）
      omit: { submittedIp: true },
      include: {
        project: {
          select: {
            id: true, projectCode: true, projectManagementItemId: true, name: true,
            procurementMethod: true, stage: true, deadline: true, openTime: true,
          },
        },
      },
    });
    // 富化 BidSupplier.confirmStatus，供前端判断是否已确认开标
    if (submissions.length > 0 && supplier) {
      const projectIds = submissions.map(s => s.projectId);
      const bidSuppliers = await this.prisma.bidSupplier.findMany({
        where: {
          projectId: { in: projectIds },
          supplierName: supplier.name,
        },
        select: { projectId: true, confirmStatus: true },
      });
      const confirmMap: Record<string, string> = {};
      for (const bs of bidSuppliers) confirmMap[bs.projectId] = bs.confirmStatus;
      for (const s of submissions) {
        (s as any).confirmStatus = confirmMap[s.projectId] || null;
        // 本人报价回显解封（bidPrice 入库密封防采购侧窥视；供应商看自己的报价是明文权利）
        if (s.bidPrice) (s as any).bidPrice = openField(s.bidPrice, process.env.KMS_SECRET!) ?? s.bidPrice;
      }
    }
    // 展示编号统一为项目管理业务编号（与可投标项目列表一致）
    return Promise.all(submissions.map(async s => ({
      ...s,
      project: await this.resolveDisplayCode(s.project),
    })));
  }

  async getSubmission(supplierId: string, projectId: string) {
    const sub = await this.prisma.supplierBidSubmission.findUnique({
      where: { supplierId_projectId: { supplierId, projectId } },
      omit: { submittedIp: true }, // 整行回给供应商——同 getMySubmissions
    });
    // 前端 BidSubmit.vue 按 fullBidFileAssetId/coverLetterFileAssetId 回读草稿——回传别名避免回显丢文件。
    if (sub) {
      (sub as any).fullBidFileAssetId = sub.technicalFileAssetId;
      (sub as any).coverLetterFileAssetId = sub.coverLetterAssetId;
      // 本人报价回显解封（回读草稿时报价可编辑的前提）
      if (sub.bidPrice) (sub as any).bidPrice = openField(sub.bidPrice, process.env.KMS_SECRET!) ?? sub.bidPrice;
    }
    if (!sub) return null;
    // A-101：回执编号 TB-yyyymmdd-NNN 存于 BidSupplier（名册级，投递时生成/继承），SupplierBidSubmission 无此列——
    // 并入返回供供应商端回执卡展示；仅增字段，既有消费方（submit 页回读草稿别名/解封报价）不受影响。
    const bid = await this.prisma.bidSupplier.findFirst({
      where: { projectId, supplierId },
      select: { receiptNo: true },
    });
    return { ...sub, receiptNo: bid?.receiptNo ?? null };
  }

  async withdrawSubmission(supplierId: string, submissionId: string) {
    const submission = await this.prisma.supplierBidSubmission.findUnique({
      where: { id: submissionId },
    });
    if (!submission || submission.supplierId !== supplierId) {
      throw new BadRequestException({ error: '投递记录不存在', code: 'NOT_FOUND' });
    }
    if (submission.status !== 'submitted') {
      throw new BadRequestException({ error: '仅已投递的可撤回', code: 'INVALID_STATUS' });
    }

    const project = await this.prisma.bidProject.findUnique({
      where: { id: submission.projectId },
      select: { stage: true, name: true, deadline: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'PROJECT_NOT_FOUND' });
    if (project.stage !== 'DOWNLOAD' && project.stage !== 'SUBMIT') {
      throw new BadRequestException({ error: '项目已进入开标或后续阶段，无法撤回', code: 'PROJECT_ALREADY_OPENING' });
    }
    // 截标后（:3005 尚未按时开标、stage 仍 SUBMIT 的窗口期）依法不得撤回
    // （《招标投标法实施条例》第 35 条：撤回投标文件应当在投标截止时间前）。
    if (project.deadline && project.deadline.getTime() < Date.now()) {
      throw new BadRequestException({ error: '投标截止时间已过，依法不得撤回投递文件', code: 'DEADLINE_PASSED' });
    }

    // 收集密封文件路径供事务后异步清理
    const assetIds = [submission.technicalFileAssetId, submission.businessFileAssetId, submission.coverLetterAssetId].filter(Boolean) as string[];

    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.supplierBidSubmission.update({
        where: { id: submissionId },
        // 撤回后整行回给供应商——能走到这里的行必已递交、必带 submittedIp，查询层剔除
        omit: { submittedIp: true },
        data: { status: 'withdrawn' },
      });

      await tx.bidSupplier.updateMany({
        where: { projectId: submission.projectId, supplierId },
        data: { submitStatus: '已撤回', encryptStatus: '已撤回' },
      });

      await tx.bidSupervisionLog.create({
        data: {
          projectId: submission.projectId,
          time: new Date(),
          role: '供应商',
          target: supplierId,
          action: '撤回投标',
          // 按事实措辞（此前恒写「截止前」；截止后撤回已被上方闸门拦截，此路径必为截止前）
          result: '供应商在投标截止时间前撤回投递文件',
          riskFlag: '无',
        },
      });

      return result;
    });

    // P1-7（第三波）：撤回不再删除 MinIO 密封对象（sealedPath=asset.key 即 C_outer 本体）——
    // dual-v2 重投时 submitBid 备份 staging 需重读该对象，删本体即反复 500 死胡同（回显「已上传」
    // 诱导直接提交）。撤回的保密边界由下载授权链收口（withdrawn 后无下载授权），密文本体留存供重投。

    return updated;
  }

  // 开标确认（供应商侧）

  /**
   * 供应商本司开标记录 + 本人投递原值对比（唱标内容与投递一致性核对）。
   * submitted.bidPrice 为解封后的投递报价（仅本人可见）；mismatch 标志口径与主持端
   * 唱标录入校验同源（opening-compare.util.ts 单一来源）。
   * 未唱标时仅返回 submitted（本司投递原值，不暴露任何他人数据）。
   */
  async getMyOpeningRecord(supplierId: string, projectId: string) {
    const bidSupplier = await this.prisma.bidSupplier.findFirst({ where: { supplierId, projectId } });
    if (!bidSupplier) return null;
    const [record, submission] = await Promise.all([
      this.prisma.bidOpeningRecord.findFirst({ where: { projectId, bidSupplierId: bidSupplier.id } }),
      this.prisma.supplierBidSubmission.findUnique({
        where: { supplierId_projectId: { supplierId, projectId } },
        select: { bidPrice: true, decryptedPrice: true, envelopeVersion: true, deliveryPeriod: true, qualityCommitment: true },
      }),
    ]);
    // 双信封（与主持端 draft 同口径）：报价指 decryptedPrice（新轨 bidPrice 列恒 null，
    // 读旧列会显示 null 价），单位为「万元」；旧轨读密封 bidPrice 解封，单位隐含在自由文本。
    // I4（评审）：dual-v3 同轨读法 + submitted 投影回传 envelopeVersion（前端解密卡挂载依据）。
    // 单位口径统一走 submissionAmountUnit（票 81b 评审：别再内联比对版本串）。
    const submittedUnit = submissionAmountUnit(submission?.envelopeVersion);
    const submittedBidPrice = submittedUnit != null
      ? (submission?.decryptedPrice ?? null)
      : (submission?.bidPrice ? openField(submission.bidPrice, process.env.KMS_SECRET!) : null);
    // 投递报价显示归一为元（与唱标总表「报价」单位统一；投递表单万元/元口径）。
    // dual-v2：以单位标记换算（153.95 万元 → 1539500），不再走旧轨锚点启发式（锚点同为
    // 万元裸数字会误判）；旧轨维持锚点归一（零漂移）。未唱标无锚点 → null，前端回落原值 + 表单单位。
    const submittedBidPriceInYuan = submittedUnit
      ? parseAmountToYuan(submittedBidPrice, { unitHint: submittedUnit })
      : resolveDisplayInYuan(submittedBidPrice, record?.amount ?? undefined);
    // 唱标金额单位标记：dual-v2 裸数字按「万元」渲染，杜绝「153.95 元」误标
    const amountUnit = (await resolveOpeningAmountUnitMap(this.prisma, projectId)).get(bidSupplier.id) ?? null;
    // 一致性比对：dual-v2 双侧同按万元换算到元后比（否则 1539500 vs 153.95 恒误报 mismatch）
    const enteredInYuan = submittedUnit ? parseAmountToYuan(record?.amount, { unitHint: submittedUnit }) : null;
    return {
      ...(record ?? {}),
      amountUnit,
      // 前端大厅 decryptStatus 初始化数据源（bidSupplier 权威值——PENDING/RUNNING/SUCCESS/DANGER，
      // 区别于 record.decryptResult 唱标文字）——WS 事件只做后续增量更新，刷新后不初始化会致
      // DANGER 态补传卡不显示（2026-10-15 真盾补传测试发现）
      decryptStatus: bidSupplier.decryptStatus,
      submitted: submission
        ? {
            envelopeVersion: submission.envelopeVersion ?? null,
            bidPrice: submittedBidPrice,
            bidPriceUnit: submittedUnit,
            bidPriceInYuan: submittedBidPriceInYuan,
            deliveryPeriod: submission.deliveryPeriod ?? null,
            qualityCommitment: submission.qualityCommitment ?? null,
            priceMismatch: record?.amount != null
              && (submittedUnit
                ? (submittedBidPriceInYuan != null && enteredInYuan != null
                    && Math.abs(submittedBidPriceInYuan - enteredInYuan) > Math.max(submittedBidPriceInYuan, enteredInYuan) * 0.005)
                : isPriceMismatch(submittedBidPriceInYuan, record.amount)),
            periodMismatch: isPeriodMismatch(submission.deliveryPeriod, record?.period),
          }
        : null,
    };
  }

  /**
   * 唱标记录列表（大厅公开视图，供应商侧）：
   * 自 OPENING 阶段起向本项目全体投标人公开各家唱标信息
   * （《电子招标投标办法》第30条：解密完成后向所有投标人公布名称/价格等唱标内容）。
   * 脱敏：异议原因/处理结果/操作人留痕（objectionReason/handleResult/handledBy/handledAt）
   * 属主持端裁决过程信息，不下发；confirmStatus 为大厅公开状态，保留。
   * 成员门控与 WS join:project 对齐（bid.gateway.ts）——非本项目投标人不得查看。
   * A-113：响应附带 fieldConfig（resolveOpeningFieldConfig——null 配置→默认四字段，与主持端
   * draft 同源），供应商端公开总表与本司对比区按同一 config 渲染动态字段。
   */
  async listOpeningRecords(supplierId: string, projectId: string) {
    const member = await this.prisma.bidSupplier.findFirst({
      where: { projectId, supplierId },
      select: { id: true },
    });
    if (!member) {
      throw new ForbiddenException({ error: '仅本项目投标人可查看开标记录', code: 'NOT_PROJECT_MEMBER' });
    }
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { stage: true, openingFieldConfig: true }, // A-113：附带唱标字段配置
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (!['OPENING', 'EVALUATING', 'ARCHIVED'].includes(project.stage)) {
      throw new BadRequestException({ error: '开标尚未开始，开标记录暂不可见', code: 'OPENING_NOT_STARTED' });
    }
    const [records, unitMap] = await Promise.all([
      this.prisma.bidOpeningRecord.findMany({
        where: { projectId },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          bidSupplierId: true,
          supplierName: true,
          amount: true,
          period: true,
          qualityTarget: true,
          bondStatus: true,
          customFields: true, // A-113：动态唱标字段值（公开表动态列渲染；法定四列仍在上方专属列）
          decryptResult: true,
          confirmStatus: true,
          confirmedAt: true,
        },
      }),
      // 唱标金额单位标记：dual-v2 裸数字按「万元」渲染——与主持端总表同一解析来源
      resolveOpeningAmountUnitMap(this.prisma, projectId),
    ]);
    return {
      fieldConfig: resolveOpeningFieldConfig(project),
      records: records.map((r) => ({ ...r, amountUnit: (r.bidSupplierId ? unitMap.get(r.bidSupplierId) : null) ?? null })),
    };
  }

  /* A-114：开标记录确认 SM2 电子签名（canonical/验签/归档，范式同回执签名通道） */

  /** 待确认态集合（「待确认」为旧值，种子/历史数据与「待供应商确认」同义）。 */
  private static readonly OPENING_PENDING_CONFIRM = ['待供应商确认', '待确认'];

  /**
   * 私有：确认/补签共用上下文——阶段门（OPENING）+ 本人投标记录（解密 SUCCESS）+
   * 本司开标记录 + 供应商 SM2 公钥（未绑盾 400）。记录不存在 → 400 RECORD_NOT_CONFIRMABLE
   * （与既有确认状态门同码，维持 API 兼容）。
   */
  private async loadOpeningConfirmContext(supplierId: string, projectId: string) {
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (!project || project.stage !== 'OPENING') {
      throw new BadRequestException({ error: '项目不在开标阶段，无法确认', code: 'PROJECT_NOT_OPENING' });
    }

    const bidSupplier = await this.prisma.bidSupplier.findFirst({ where: { supplierId, projectId } });
    if (!bidSupplier) throw new BadRequestException({ error: '投标记录不存在', code: 'BID_SUPPLIER_NOT_FOUND' });
    if (bidSupplier.decryptStatus !== 'SUCCESS') {
      throw new BadRequestException({ error: `${bidDocumentLabel(project.procurementMethod)}尚未解密成功`, code: 'NOT_DECRYPTED' });
    }

    const record = await this.prisma.bidOpeningRecord.findFirst({ where: { projectId, bidSupplierId: bidSupplier.id } });
    if (!record) {
      throw new BadRequestException({ error: '当前开标记录不可确认（仅待供应商确认状态可操作）', code: 'RECORD_NOT_CONFIRMABLE' });
    }

    // D5 口径统一：验签公钥=本供应商唯一 ACTIVE SupplierCert（与回执/主链同口径，不读旧列）
    // SCCA 全面适配（2026-10-14）：旧轨免签时无需证书（调用方按 signature 有无决定是否取 cert）
    const cert = await this.findActiveCertForSigning(supplierId, 'verify').catch((e: any) => {
      if (e?.getResponse?.()?.code === 'SM2_PUBLIC_KEY_MISSING') return null;
      throw e;
    });
    // I8（评审）：确认分支需要投递轨道——v3 轨强制 P7，legacy/v2 走旧逻辑
    const trackSub = await this.prisma.supplierBidSubmission.findUnique({
      where: { supplierId_projectId: { supplierId, projectId } },
      select: { envelopeVersion: true },
    });
    return { project, bidSupplier, record, cert, submissionTrack: trackSub?.envelopeVersion ?? 'legacy' };
  }

  /**
   * 取开标确认待签负载（A-114）：服务端以 DB 为准重建 canonical，不信任客户端传入。
   * 可用条件 = 记录待确认（purpose=confirm，首次确认签名）或已确认且未签名（purpose=resign，补签）。
   * dual-v3（Task7）：canonical v2——不含金额明文，记录内容经快照哈希（amountUnit 进快照）钉死。
   */
  async getOpeningConfirmPayload(supplierId: string, projectId: string) {
    const { bidSupplier, record } = await this.loadOpeningConfirmContext(supplierId, projectId);
    let purpose: 'confirm' | 'resign';
    if (SupplierPortalService.OPENING_PENDING_CONFIRM.includes(record.confirmStatus)) {
      purpose = 'confirm';
    } else if (record.confirmStatus === '供应商已确认' && !record.confirmSignature) {
      purpose = 'resign';
    } else {
      throw new BadRequestException({ error: '当前开标记录不可确认（仅待供应商确认状态可操作）', code: 'RECORD_NOT_CONFIRMABLE' });
    }
    // 轨道分派（2026-10-14 e2e 修复）：dual-v3 行返 v2（金额出签）；
    // legacy/dual-v2 行返 v1（历史证据格式——旧轨 SM2 提交分支按 v1 重算）
    const trackSub = await this.prisma.supplierBidSubmission.findUnique({
      where: { supplierId_projectId: { supplierId, projectId } },
      select: { envelopeVersion: true },
    });
    if (trackSub?.envelopeVersion === 'dual-v3') {
      const v2 = await this.buildOpeningConfirmV2(supplierId, projectId, purpose, record);
      return { payload: JSON.parse(v2.canonical), canonical: v2.canonical, recordSnapshot: v2.recordSnapshot, openingRecordHash: v2.openingRecordHash };
    }
    const v1canonical = buildOpeningConfirmCanonical({
      purpose, projectId, supplierId,
      bidSupplierId: bidSupplier.id, recordId: record.id,
      supplierName: record.supplierName,
      amount: record.amount, period: record.period, qualityTarget: record.qualityTarget,
      bondStatus: record.bondStatus, decryptResult: record.decryptResult,
    });
    return { payload: JSON.parse(v1canonical), canonical: v1canonical };
  }

  /**
   * 私有：v2 canonical 组装（payload 端点与 confirmOpening v3 分支共用——同源重建，防漂移）。
   * submission/revision=投递版本锚点（Task0 revision 列）；session/record 无版本列，revision 恒 0
   * 占位（内容完整性由 openingRecordHash 承担）。
   */
  private async buildOpeningConfirmV2(
    supplierId: string,
    projectId: string,
    purpose: 'confirm' | 'resign',
    record: { id: string; supplierName: string; amount: string; amountUnit?: string | null; period: string; qualityTarget: string; bondStatus: string; decryptResult: string; customFields?: unknown },
  ) {
    const [submission, session] = await Promise.all([
      this.prisma.supplierBidSubmission.findUnique({
        where: { supplierId_projectId: { supplierId, projectId } },
        select: { id: true, revision: true },
      }),
      this.prisma.bidOpeningSession.findUnique({ where: { projectId }, select: { id: true } }),
    ]);
    const recordSnapshot = {
      supplierName: record.supplierName,
      amount: record.amount,
      amountUnit: record.amountUnit ?? null, // 万元/元单位歧义在快照内钉死（2026-09-14 铁律）
      period: record.period,
      qualityTarget: record.qualityTarget,
      bondStatus: record.bondStatus,
      decryptResult: record.decryptResult,
      customFields: record.customFields ?? null,
    };
    const openingRecordHash = computeOpeningRecordHash(recordSnapshot);
    const canonical = buildOpeningConfirmCanonicalV2({
      purpose,
      recordId: record.id,
      recordRevision: 0,
      submissionId: submission?.id ?? null,
      revision: submission?.revision ?? 0,
      openingSessionId: session?.id ?? null,
      sessionRevision: 0,
      openingRecordHash,
    });
    return { canonical, recordSnapshot, openingRecordHash };
  }

  /**
   * 确认/补签开标记录（单端点双语义，A-114）：
   * - confirm（待确认态）：原确认事务（记录态+confirmedAt+bidSupplier CONFIRMED+监督日志）+ 追加
   *   签名归档；WS notifyOpeningConfirmed 与 autoHandoverIfDone 保留。
   * - resign（已确认未签名）：不进状态机——仅回填签名证据+监督日志；无 WS、无 autoHandover；幂等。
   * dual-v3（Task7）：operationId+signP7 走 CaVerificationService P7 验签（canonical v2——金额不进签，
   * 快照哈希钉内容）；两分支验签前置，失败 400 OPENING_CONFIRM_SIGNATURE_INVALID。
   * 旧轨保持 v1 canonical 重建 + SM2 验签（空签名=unsigned-legacy，SCCA 全面适配口径）。
   * Wave 5-1 状态门不变：仅待确认态可确认（异议已处理-退回/已异议态不得翻回确认）。
   */
  async confirmOpening(
    supplierId: string,
    projectId: string,
    signature: string,
    v3?: { operationId?: string; signatureFormat?: string; signP7?: string },
  ) {
    const { bidSupplier, record, cert, submissionTrack } = await this.loadOpeningConfirmContext(supplierId, projectId);
    let purpose: 'confirm' | 'resign';
    if (SupplierPortalService.OPENING_PENDING_CONFIRM.includes(record.confirmStatus)) {
      purpose = 'confirm';
    } else if (record.confirmStatus === '供应商已确认') {
      purpose = 'resign';
    } else {
      // 状态门（Wave 5-1，与 host 侧 R7 状态机对称；UI 已门控，此为 API 防线）
      throw new BadRequestException({ error: '当前开标记录不可确认（仅待供应商确认状态可操作）', code: 'RECORD_NOT_CONFIRMABLE' });
    }

    // 补签幂等：已签名直接返回（不再验签/写库）
    if (purpose === 'resign' && record.confirmSignature) {
      return { success: true, alreadySigned: true };
    }

    let confirmSignature: Prisma.InputJsonValue;
    let pendingOpCommit: { id: string; result: Record<string, unknown> } | null = null;

    if (v3?.operationId && v3?.signatureFormat === 'scca-pkcs7-base64' && v3?.signP7) {
      // I-2（阶段2 终审）：轨道一致性校验——v3 提交仅对 dual-v3 投递行放行
      // （payload 端点按轨道分派 v2/v1，但 submit 端点按请求形状分派——
      //  legacy/v2 行手工构造 v3 式提交会按 v2 重算导致必败且报错误导）
      if (submissionTrack !== 'dual-v3') {
        throw new BadRequestException({ error: '该投标投递不支持此签名确认方式——请按投标时使用的加密方式操作，或联系平台管理员', code: 'NOT_DUAL_TRACK' });
      }
      // ── SCCA dual-v3 轨（Task7）：canonical v2 + P7 验签 ──
      const op = await this.prisma.caOperation.findUnique({ where: { id: v3.operationId } });
      if (!op || op.subjectId !== supplierId) {
        throw new BadRequestException({ error: '操作不存在或非本人', code: 'OPERATION_INVALID' });
      }
      if (op.purpose !== 'opening-confirm') {
        throw new BadRequestException({ error: `purpose='${op.purpose}' 非 opening-confirm`, code: 'PURPOSE_MISMATCH' });
      }
      if (op.status !== 'PAYLOAD_READY') {
        throw new ConflictException({ error: '操作已提交或已失效，请重新发起', code: 'OPERATION_NOT_COMMITTABLE' });
      }
      const binding = await this.prisma.supplierCert.findFirst({
        where: { supplierId, bindingStatus: 'ACTIVE', credentialScheme: 'scca-pkcs7' },
        include: { signingCaCertificate: true },
      });
      if (!binding?.signingCaCertificate) {
        throw new BadRequestException({ error: '尚未绑定 CA 证书（U盾），请先在「证书与U盾」页完成绑定后重试', code: 'CA_NOT_BOUND' });
      }
      const v2 = await this.buildOpeningConfirmV2(supplierId, projectId, purpose, record);
      const verification = await this.caVerificationService!.verifySignature({
        p7B64: v3.signP7,
        expectedToSign: v2.canonical,
        purpose: 'bind',
        expectedSignCert: {
          serialHex: binding.signingCaCertificate.serialHex,
          sha256: binding.signingCaCertificate.sha256Fingerprint,
        },
      });
      if (!verification.ok) {
        throw new BadRequestException({ error: verificationFailedMessage('开标确认签名', verification.code), code: 'OPENING_CONFIRM_SIGNATURE_INVALID' });
      }
      confirmSignature = {
        payload: JSON.parse(v2.canonical),
        signature: v3.signP7,
        algorithm: 'scca-pkcs7-base64',
        verifiedAt: new Date().toISOString(),
        certSn: binding.certSn,
        certPublicKey: binding.publicKey, // D4 签时快照
        openingRecordHash: v2.openingRecordHash,
        recordRevision: 0,
      };
      // I2：CAS commit 移至业务写成功后（T8）——闭包挂起，confirm 事务/resign 写各自成功后烧
      pendingOpCommit = { id: v3.operationId, result: { success: true, projectId, recordId: record.id, purpose } as any };
    } else {
      // I8（评审）：v3 轨不降级——开标确认必须 P7（A-114 防抵赖）
      if (submissionTrack === 'dual-v3') {
        throw new BadRequestException({ error: '开标确认须以 U盾 P7 签名签署', code: 'OPENING_CONFIRM_P7_REQUIRED' });
      }
      // ── 旧轨：v1 canonical 重建 + SM2 验签（空=unsigned-legacy）──
      const canonical = buildOpeningConfirmCanonical({
        purpose, projectId, supplierId,
        bidSupplierId: bidSupplier.id, recordId: record.id,
        supplierName: record.supplierName,
        amount: record.amount, period: record.period, qualityTarget: record.qualityTarget,
        bondStatus: record.bondStatus, decryptResult: record.decryptResult,
      });
      // SCCA 全面适配（2026-10-14）：旧轨免签——signature 空则跳过验签（unsigned-legacy）
      if (signature && !cert) {
        throw new BadRequestException({ error: '未找到有效绑定证书，无法验签开标确认', code: 'SM2_PUBLIC_KEY_MISSING' });
      }
      if (signature && !this.signatureService.verify(canonical, signature, cert!.publicKey)) {
        throw new BadRequestException({ error: '开标确认电子签名验证失败（SM2）', code: 'OPENING_CONFIRM_SIGNATURE_INVALID' });
      }
      // D4 签时快照：certSn+certPublicKey 随证据存档（换绑/撤销/过期不影响事后复验）
      confirmSignature = {
        payload: JSON.parse(canonical),
        signature: signature || null,
        algorithm: signature ? 'SM2/SM3' : 'unsigned-legacy',
        verifiedAt: signature ? new Date().toISOString() : null,
        certSn: signature ? cert!.certSn : null,
        certPublicKey: signature ? cert!.publicKey : null,
      };
    }

    const commitOp = async () => {
      if (!pendingOpCommit) return;
      const commit = await this.prisma.caOperation.updateMany({
        where: { id: pendingOpCommit.id, status: 'PAYLOAD_READY' },
        data: { status: 'COMMITTED', result: pendingOpCommit.result as any },
      });
      if (commit.count === 0) {
        throw new ConflictException({ error: '操作已被提交，请重新发起', code: 'OPERATION_NOT_COMMITTABLE' });
      }
    };

    if (purpose === 'confirm') {
      await this.prisma.$transaction(async (tx) => {
        await tx.bidOpeningRecord.updateMany({
          where: { projectId, bidSupplierId: bidSupplier.id },
          data: {
            confirmStatus: '供应商已确认', confirmedAt: new Date(),
            confirmSignature, confirmSignedAt: new Date(),
          },
        });
        await tx.bidSupplier.update({ where: { id: bidSupplier.id }, data: { confirmStatus: 'CONFIRMED' } });
        await tx.bidSupervisionLog.create({
          data: {
            projectId, time: new Date(), role: '供应商', target: bidSupplier.supplierName,
            action: '确认唱标信息（电子签名）', result: '供应商确认开标记录无误', riskFlag: '无',
          },
        });
      });
      await commitOp();
      this.gateway?.notifyOpeningConfirmed(projectId, supplierId, {
        projectId, supplierId, supplierName: bidSupplier.supplierName, timestamp: Date.now(),
      });
      // 终局即固化（A）：确认唱标是最后一类终局写入——全体终局则自动固化开标文件包（幂等、不阻塞确认响应）
      void this.bidService.autoHandoverIfDone(projectId, '供应商确认唱标');
      return { success: true };
    }

    // 补签：唯一键（projectId+bidSupplierId）定点回填，不改任何状态字段（confirmStatus/confirmedAt/bidSupplier 均不动）
    await this.prisma.bidOpeningRecord.update({
      where: { projectId_bidSupplierId: { projectId, bidSupplierId: bidSupplier.id } },
      data: { confirmSignature, confirmSignedAt: new Date() },
    });
    await commitOp();
    await this.prisma.bidSupervisionLog.create({
      data: {
        projectId, time: new Date(), role: '供应商', target: bidSupplier.supplierName,
        action: '补签开标确认电子签名', result: '已确认开标记录补签 SM2/SM3 电子签名', riskFlag: '低风险',
      },
    });
    return { success: true, alreadySigned: false };
  }

  async disputeOpening(supplierId: string, projectId: string, reason: string) {
    if (!reason?.trim()) {
      throw new BadRequestException({ error: '请填写异议原因', code: 'MISSING_REASON' });
    }

    // 阶段门控 — 仅在开标阶段可提出异议
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (!project || project.stage !== 'OPENING') {
      throw new BadRequestException({ error: '项目不在开标阶段，无法提出异议', code: 'PROJECT_NOT_OPENING' });
    }

    const bidSupplier = await this.prisma.bidSupplier.findFirst({ where: { supplierId, projectId } });
    if (!bidSupplier) throw new BadRequestException({ error: '投标记录不存在', code: 'BID_SUPPLIER_NOT_FOUND' });

    // Wave 5-1：状态门——仅待确认态的记录可异议（与 host 侧 R7 状态机对称；UI 已门控，此为 API 防线）。
    // 异议处理退回后记录态为「异议已处理-退回」——供应商不可再异议（R7 闭环；如需再异议走线下/
    // 书面渠道），已确认/已处理态同样不可翻回异议态。「待确认」为旧值，与「待供应商确认」同义。
    const PENDING_CONFIRM = ['待供应商确认', '待确认'];
    const record = await this.prisma.bidOpeningRecord.findFirst({ where: { projectId, bidSupplierId: bidSupplier.id } });
    if (!record || !PENDING_CONFIRM.includes(record.confirmStatus)) {
      throw new BadRequestException({ error: '当前开标记录不可异议（仅待供应商确认状态可操作）', code: 'RECORD_NOT_DISPUTABLE' });
    }

    await this.prisma.$transaction(async (tx) => {
      // P3-11（2026-11-20 全链路审查）：行锁 BidProject——与 completeOpening 的
      // lockAndReassertStage 同锁串行化，堵「completeOpening 事务内复查通过→提交前异议落库」
      // 的文件包快照缺异议窗口（亚秒级 TOCTOU 收窄归零：两侧互斥于同一把行锁）。
      await tx.$queryRaw`SELECT id FROM "BidProject" WHERE id = ${projectId} FOR UPDATE`;
      await tx.bidOpeningRecord.updateMany({
        where: { projectId, bidSupplierId: bidSupplier.id },
        data: { confirmStatus: '供应商提出异议', objectionReason: reason },
      });
      await tx.bidSupplier.update({ where: { id: bidSupplier.id }, data: { confirmStatus: 'DISPUTED' } });
      // 首笔异议记录 disputedSince（供超时检测）
      const session = await tx.bidOpeningSession.findUnique({ where: { projectId }, select: { disputedSince: true } });
      if (!session?.disputedSince) {
        await tx.bidOpeningSession.update({ where: { projectId }, data: { disputedSince: new Date() } });
      }
      await tx.bidSupervisionLog.create({
        data: {
          projectId, time: new Date(), role: '供应商', target: bidSupplier.supplierName,
          action: '提出开标异议', result: reason, riskFlag: '中风险',
        },
      });
    });
    this.gateway?.notifyOpeningDisputed(projectId, supplierId, {
      projectId, supplierId, supplierName: bidSupplier.supplierName, reason, timestamp: Date.now(),
    });
    return { success: true };
  }

  // Dashboard Stats

  async getDashboardStats(userId: string) {
    const supplier = await this.prisma.supplier.findUnique({
      where: { userId },
      include: {
        contacts: true,
        qualifications: true,
        bankAccounts: true,
        performances: true,
      },
    });
    if (!supplier) return null;

    const [
      evaluationCount,
      submissionCount,
      pendingChanges,
      unreadNotifications,
    ] = await Promise.all([
      this.prisma.supplierEvaluation.count({ where: { supplierId: supplier.id } }),
      this.prisma.supplierBidSubmission.count({ where: { supplierId: supplier.id, status: 'submitted' } }),
      this.prisma.supplierChangeRecord.count({ where: { supplierId: supplier.id, status: 'PENDING' } }),
      this.prisma.notification.count({ where: { userId, isRead: false } }),
    ]);

    // Expiring qualifications
    const thirtyDaysLater = new Date(Date.now() + 30 * 24 * 3600 * 1000);
    const expiringQualifications = await this.prisma.supplierQualification.count({
      where: {
        supplierId: supplier.id,
        validTo: { lte: thirtyDaysLater, gte: new Date() },
        status: '有效',
      },
    });

    // Profile completeness calculation
    const completeness = this.calculateProfileCompleteness(supplier);

    return {
      supplierStatus: supplier.status,
      evaluationCount,
      submissionCount,
      qualificationCount: supplier.qualifications.length,
      pendingChanges,
      unreadNotifications,
      expiringQualifications,
      profileCompleteness: completeness,
    };
  }

  /**
   * 注册 2.0 口径的资料完整度（满分 100）：
   *   基本信息 45（17 项：含 logo/机构代码/国别/区域/详细地址/注册资本/行业/法人电话/邮箱/官网）
   *   联系人 15（至少 1 个完整联系人 + 主要联系人 + 联系人身份证 + 性别）
   *   银行账户 10（至少 1 个户名/开户银行/账号齐全的账户）
   *   资质信息 20（营业执照 12 + 其他资质 ≥1 项 4 + 附加材料 4）
   *   主体业绩 10（至少 1 项业绩）
   */
  private calculateProfileCompleteness(supplier: any): {
    score: number;
    missing: string[];
    categories: {
      basic: { score: number; max: number; filled: number; total: number; missing: string[] };
      contacts: { score: number; max: number; filled: number; total: number; missing: string[]; count: number; hasPrimary: boolean };
      qualifications: { score: number; max: number; filled: number; total: number; missing: string[]; count: number; hasLicense: boolean };
      bankAccounts: { score: number; max: number; filled: number; total: number; missing: string[]; count: number };
      performances: { score: number; max: number; filled: number; total: number; missing: string[]; count: number };
    };
  } {
    const missing: string[] = [];

    // 基本信息（45 分，17 项）
    let basicScore = 0;
    const basicMax = 45;
    const basicMissing: string[] = [];
    const basicTotal = 17;
    let basicFilled = 0;
    const basicItems: Array<[string, any, number]> = [
      ['公司名称', supplier.name, 3],
      ['统一社会信用代码', supplier.creditCode, 3],
      ['机构代码', supplier.organizationCode, 3],
      ['公司体制类型', supplier.enterpriseType, 2],
      ['法人姓名', supplier.legalPerson, 2],
      ['法人身份证号', supplier.legalPersonIdCard, 2],
      ['法人联系电话', supplier.legalPersonPhone, 3],
      ['注册地址', supplier.registeredAddress, 2],
      ['详细地址', supplier.detailedAddress, 3],
      ['主要经营业务范围', supplier.businessScope, 2],
      ['公司标志', supplier.logoUrl, 3],
      ['国别', supplier.country, 3],
      ['所属行政区域', supplier.region, 3],
      ['注册资金', supplier.registeredCapital, 2],
      ['所属的国民经济行业', supplier.industry, 3],
      ['公司邮箱', supplier.companyEmail, 3],
      ['公司官网地址', supplier.companyWebsite, 3],
    ];
    for (const [label, value, pts] of basicItems) {
      if (value !== null && value !== undefined && String(value).trim() !== '') { basicScore += pts; basicFilled++; }
      else basicMissing.push(label);
    }
    missing.push(...basicMissing);

    // 联系人（15 分）
    let contactScore = 0;
    const contactMax = 15;
    const contacts: any[] = supplier.contacts || [];
    const contactCount = contacts.length;
    const contactFilled = contactCount;
    const contactTotal = Math.max(contactCount, 1);
    const contactMissing: string[] = [];
    // phone 列已国密密封——正则校验前宽容拆封（等保+密评；密文非手机格式会被判不完整）
    const hasCompleteContact = contacts.some((c) => c.name?.trim() && /^1\d{10}$/.test(openPiiForMask(c.phone)?.trim() || ''));
    const contactHasPrimary = contacts.some((c) => c.isPrimary);
    if (hasCompleteContact) contactScore += 8; else contactMissing.push('联系人');
    if (contactHasPrimary) contactScore += 3; else contactMissing.push('主要联系人');
    if (contactCount > 0 && contacts.every((c) => c.idCard?.trim())) contactScore += 2; else contactMissing.push('联系人身份证号');
    if (contactCount > 0 && contacts.every((c) => c.gender)) contactScore += 2; else contactMissing.push('联系人性别');
    missing.push(...contactMissing);

    // 银行账户（10 分）
    let bankScore = 0;
    const bankMax = 10;
    const banks: any[] = supplier.bankAccounts || [];
    const bankCount = banks.length;
    const bankMissing: string[] = [];
    const hasValidBank = banks.some((b) => b.accountName?.trim() && b.bankName?.trim() && b.accountNo?.trim());
    if (hasValidBank) bankScore += 10; else bankMissing.push('银行账户');
    missing.push(...bankMissing);

    // 资质信息（20 分）
    let qualScore = 0;
    const qualMax = 20;
    const quals: any[] = supplier.qualifications || [];
    const qualCount = quals.length;
    const qualFilled = qualCount;
    const qualTotal = Math.max(qualCount, 1);
    const qualMissing: string[] = [];
    const qualHasLicense = quals.some((q) => q.type === '营业执照' && q.fileUrl);
    const hasOtherQual = quals.some((q) => q.type !== '营业执照' && q.fileUrl);
    const allHaveAttachments = qualCount > 0 && quals.every((q) => Array.isArray(q.attachments) && q.attachments.length > 0);
    if (qualHasLicense) qualScore += 12; else qualMissing.push('营业执照');
    if (hasOtherQual) qualScore += 4; else qualMissing.push('其他资质');
    if (allHaveAttachments) qualScore += 4; else qualMissing.push('资质附加材料');
    missing.push(...qualMissing);

    // 主体业绩（10 分）
    let perfScore = 0;
    const perfMax = 10;
    const perfs: any[] = supplier.performances || [];
    const perfCount = perfs.length;
    const perfMissing: string[] = [];
    if (perfCount > 0) perfScore += 10; else perfMissing.push('主体业绩');
    missing.push(...perfMissing);

    const score = basicScore + contactScore + bankScore + qualScore + perfScore;

    return {
      score,
      missing,
      categories: {
        basic: { score: basicScore, max: basicMax, filled: basicFilled, total: basicTotal, missing: basicMissing },
        contacts: { score: contactScore, max: contactMax, filled: contactFilled, total: contactTotal, missing: contactMissing, count: contactCount, hasPrimary: contactHasPrimary },
        qualifications: { score: qualScore, max: qualMax, filled: qualFilled, total: qualTotal, missing: qualMissing, count: qualCount, hasLicense: qualHasLicense },
        bankAccounts: { score: bankScore, max: bankMax, filled: hasValidBank ? 1 : 0, total: 1, missing: bankMissing, count: bankCount },
        performances: { score: perfScore, max: perfMax, filled: perfCount > 0 ? 1 : 0, total: 1, missing: perfMissing, count: perfCount },
      },
    };
  }

  // 供应商自有档案（合同/框架协议自建留存）

  async listOwnArchives(supplierId: string, category?: 'contract' | 'framework') {
    return this.prisma.supplierOwnArchive.findMany({
      where: { supplierId, ...(category ? { category } : {}) },
      orderBy: [{ endDate: 'asc' }, { createdAt: 'desc' }],
    });
  }

  async createOwnArchive(supplierId: string, dto: {
    category: string; title: string; refCode?: string; counterparty?: string; amount?: string;
    signDate?: string; startDate?: string; endDate?: string; scope?: string; note?: string;
    files?: { name: string; url: string }[];
  }) {
    if (!['contract', 'framework'].includes(dto.category)) {
      throw new BadRequestException({ error: '档案类别不合法（contract|framework）', code: 'BAD_CATEGORY' });
    }
    if (!dto.title?.trim()) throw new BadRequestException({ error: '名称为必填', code: 'TITLE_REQUIRED' });
    return this.prisma.supplierOwnArchive.create({
      data: {
        supplierId,
        category: dto.category,
        title: dto.title.trim(),
        refCode: dto.refCode?.trim() || null,
        counterparty: dto.counterparty?.trim() || null,
        amount: dto.amount?.trim() || null,
        signDate: dto.signDate ? new Date(dto.signDate) : null,
        startDate: dto.startDate ? new Date(dto.startDate) : null,
        endDate: dto.endDate ? new Date(dto.endDate) : null,
        scope: dto.scope?.trim() || null,
        note: dto.note?.trim() || null,
        files: dto.files ?? [],
      },
    });
  }

  async updateOwnArchive(supplierId: string, id: string, dto: Record<string, any>) {
    const row = await this.prisma.supplierOwnArchive.findUnique({ where: { id } });
    if (!row || row.supplierId !== supplierId) {
      throw new BadRequestException({ error: '档案不存在', code: 'NOT_FOUND' });
    }
    const data: Record<string, any> = {};
    const strFields = ['title', 'refCode', 'counterparty', 'amount', 'scope', 'note'];
    for (const f of strFields) {
      if (dto[f] !== undefined) data[f] = String(dto[f]).trim() || null;
    }
    for (const f of ['signDate', 'startDate', 'endDate']) {
      if (dto[f] !== undefined) data[f] = dto[f] ? new Date(dto[f]) : null;
    }
    if (dto.files !== undefined) data.files = Array.isArray(dto.files) ? dto.files : [];
    return this.prisma.supplierOwnArchive.update({ where: { id }, data });
  }

  async deleteOwnArchive(supplierId: string, id: string) {
    const row = await this.prisma.supplierOwnArchive.findUnique({ where: { id } });
    if (!row || row.supplierId !== supplierId) {
      throw new BadRequestException({ error: '档案不存在', code: 'NOT_FOUND' });
    }
    await this.prisma.supplierOwnArchive.delete({ where: { id } });
    return { ok: true };
  }

  // Password

  async changePassword(userId: string, oldPassword: string, newPassword: string) {
    const { compareSync, hashSync } = await import('bcryptjs')
    const user = await this.prisma.user.findUnique({ where: { id: userId } })
    if (!user?.passwordHash || !compareSync(oldPassword, user.passwordHash)) {
      throw new BadRequestException({ error: '原密码不正确', code: 'WRONG_PASSWORD' })
    }
    await this.prisma.user.update({
      where: { id: userId },
      data: { passwordHash: hashSync(newPassword, 10), passwordVault: encryptPasswordVault(newPassword) ?? null, passwordChangedAt: new Date() }, // R6-5①
    })
    return { success: true }
  }

  // 临时供应商申请转为正式（提交资料变更请求，管理员审批后补全字段并取消 isTemporary）
  async convertToRegular(userId: string, dto: ConvertToRegularDto) {
    const supplier = await this.prisma.supplier.findUnique({ where: { userId } });
    if (!supplier) throw new BadRequestException({ error: '供应商信息不存在', code: 'NOT_FOUND' });
    if (!supplier.isTemporary) throw new BadRequestException({ error: '非临时供应商无需转正', code: 'NOT_TEMPORARY' });
    // 2026-12-10 用户裁定「转为正式供应商就必须提供完整数据」：提交时点即按完整口径逐项校验，
    // 查重与材料文件归属一并前置——不留「提交成功、审批时才炸」的悬死记录
    const { data } = validateConvertToRegularPayload(dto, { allowLegacy: false });
    await assertConvertDuplicates(this.prisma, supplier.id, data!);
    await assertConvertFilesOwned(this.prisma, userId, data!);
    const record = await this.prisma.supplierChangeRecord.create({
      data: {
        supplierId: supplier.id,
        fieldName: 'convertToRegular',
        fieldLabel: '临时转正式',
        // PII（法人身份证/法定代表人联系电话/公司邮箱/联系人证号手机邮箱/银行账号）在 JSON 内密封落库（等保+密评）；审批应用端拆封
        newValue: sealChangeValue('convertToRegular', JSON.stringify({ ...data!, schemaVersion: CONVERT_PAYLOAD_VERSION })) as string,
        status: 'PENDING',
      },
    });
    return { success: true, record };
  }

  // 临时供应商过期续期（凭新邀请码；公开接口——过期账号登录不了，无法走鉴权调用）
  async reactivateTemporary(dto: { username: string; password: string; invitationCode: string }) {
    const { compareSync } = await import('bcryptjs');
    const user = await this.prisma.user.findFirst({
      where: { username: dto.username.trim(), role: 'supplier' },
      select: { id: true, passwordHash: true },
    });
    // 密码错误不区分账号是否存在（防枚举），但因续期需明确指引，单独提示
    if (!user?.passwordHash || !compareSync(dto.password, user.passwordHash)) {
      throw new BadRequestException({ error: '用户名或密码错误', code: 'INVALID_CREDENTIALS' });
    }
    const supplier = await this.prisma.supplier.findUnique({
      where: { userId: user.id },
      select: { id: true, name: true, isTemporary: true },
    });
    if (!supplier) throw new BadRequestException({ error: '供应商信息不存在', code: 'NOT_FOUND' });
    if (!supplier.isTemporary) throw new BadRequestException({ error: '正式供应商无需续期', code: 'NOT_TEMPORARY' });

    const code = dto.invitationCode.toUpperCase().trim();
    const inv = await this.prisma.supplierInvitation.findUnique({ where: { code } });
    if (!inv) throw new BadRequestException({ error: '邀请码不存在', code: 'INVITATION_NOT_FOUND' });
    if (inv.status !== 'ACTIVE') throw new BadRequestException({ error: `邀请码不可用（${inv.status}）`, code: 'INVITATION_INVALID' });
    if (inv.expiresAt < new Date()) throw new BadRequestException({ error: '邀请码已过期', code: 'INVITATION_EXPIRED' });

    await this.prisma.$transaction(async (tx) => {
      await tx.supplier.update({ where: { id: supplier.id }, data: { temporaryExpiresAt: inv.expiresAt } });
      await tx.supplierInvitation.update({
        where: { id: inv.id },
        data: { status: 'USED', usedById: supplier.id, usedAt: new Date() },
      });
    });
    return { success: true, temporaryExpiresAt: inv.expiresAt, validityDays: inv.validityDays, name: supplier.name };
  }

  // A-143：评标澄清在线答复（编辑+附件+SM2 电子签名，spec §3.4）

  /** 寻址本司的评标澄清（type='clarification'）；EVALUATING/ARCHIVED 可见 */
  async listBidClarificationsForSupplier(projectId: string, supplierId: string) {
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { stage: true } });
    if (!project) throw new NotFoundException({ error: '项目不存在', code: 'PROJECT_NOT_FOUND' });
    const membership = await this.prisma.bidSupplier.findFirst({ where: { projectId, supplierId }, select: { id: true } });
    if (!membership) throw new ForbiddenException({ error: '贵司非本项目投标人', code: 'NOT_BIDDER' });
    const items = await this.prisma.bidClarification.findMany({
      where: { projectId, type: 'clarification', supplierId },
      orderBy: { createdAt: 'asc' },
    });
    // 签名 payload 全串不回传列表（列表只给摘要）
    return items.map((c) => this.stripReplySignature(c));
  }

  /** 取 canonical 串（无状态、不落库）——前端直接对此串 U盾签名。
   *  dual-v3（Task8）：canonical v2——reply 全文出签（replySha256 摘要），附件排序+去重。 */
  async getClarificationReplyPayload(
    projectId: string, cid: string, supplierId: string,
    user: { sub: string }, dto: ClarificationReplyDraftDto,
  ) {
    await this.assertReplyable(projectId, cid, supplierId);
    const attachments = await this.loadOwnedAttachments(dto.attachmentIds ?? [], user.sub);
    // 轨道分派（2026-10-14 e2e 修复）：dual-v3 行返 v2 canonical（reply 摘要出签）；
    // legacy/dual-v2 行返 v1（历史证据格式——旧轨 SM2 提交分支按 v1 重算，两者必须同源）
    const trackSub = await this.prisma.supplierBidSubmission.findUnique({
      where: { supplierId_projectId: { supplierId, projectId } },
      select: { envelopeVersion: true },
    });
    const canonical = trackSub?.envelopeVersion === 'dual-v3'
      ? buildClarificationReplyCanonicalV2({
          clarificationId: cid, projectId, supplierId,
          reply: dto.reply, attachments, replyRevision: 0,
        })
      : buildClarificationReplyCanonical({
          clarificationId: cid, projectId, supplierId,
          reply: dto.reply, attachments, certSn: dto.certSn ?? '',
        });
    return { payload: canonical, canonical };
  }

  /** 提交签名答复：重算 canonical + 验签 + 落库 + WS 广播。
   *  dual-v3（Task8）：operationId+signP7 → CaVerificationService P7 验签（canonical v2——
   *  reply 摘要入签，附件排序+去重）；证据含 certSn/certPublicKey（D4 快照）+replySha256。
   *  旧轨：v1 canonical + SM2 验签（空签=免签照走，SCCA 全面适配口径）。 */
  async submitClarificationReply(
    projectId: string, cid: string, supplierId: string,
    user: { sub: string; name?: string; username?: string }, dto: SubmitClarificationReplyDto,
  ) {
    const clar = await this.assertReplyable(projectId, cid, supplierId);
    const attachments = await this.loadOwnedAttachments(dto.attachmentIds ?? [], user.sub);
    // I8（评审）：澄清答复的轨道由投递行决定——v3 轨强制 P7（A-143 防抵赖）
    const trackSub = await this.prisma.supplierBidSubmission.findUnique({
      where: { supplierId_projectId: { supplierId, projectId } },
      select: { envelopeVersion: true },
    });

    let replySignature: Record<string, unknown>;
    let replyChannel: string;
    let pendingOpCommit: { id: string; result: Record<string, unknown> } | null = null;

    if (dto.operationId && dto.signatureFormat === 'scca-pkcs7-base64' && dto.signP7) {
      // ── SCCA dual-v3 轨（Task8）──
      const op = await this.prisma.caOperation.findUnique({ where: { id: dto.operationId } });
      if (!op || op.subjectId !== supplierId) {
        throw new BadRequestException({ error: '操作不存在或非本人', code: 'OPERATION_INVALID' });
      }
      if (op.purpose !== 'clarification') {
        throw new BadRequestException({ error: `purpose='${op.purpose}' 非 clarification`, code: 'PURPOSE_MISMATCH' });
      }
      if (op.status !== 'PAYLOAD_READY') {
        throw new ConflictException({ error: '操作已提交或已失效，请重新发起', code: 'OPERATION_NOT_COMMITTABLE' });
      }
      const binding = await this.prisma.supplierCert.findFirst({
        where: { supplierId, bindingStatus: 'ACTIVE', credentialScheme: 'scca-pkcs7' },
        include: { signingCaCertificate: true },
      });
      if (!binding?.signingCaCertificate) {
        throw new BadRequestException({ error: '尚未绑定 CA 证书（U盾），请先在「证书与U盾」页完成绑定后重试', code: 'CA_NOT_BOUND' });
      }
      const canonical = buildClarificationReplyCanonicalV2({
        clarificationId: cid, projectId, supplierId,
        reply: dto.reply, attachments, replyRevision: 0,
      });
      const verification = await this.caVerificationService!.verifySignature({
        p7B64: dto.signP7,
        expectedToSign: canonical,
        purpose: 'bind',
        expectedSignCert: {
          serialHex: binding.signingCaCertificate.serialHex,
          sha256: binding.signingCaCertificate.sha256Fingerprint,
        },
      });
      if (!verification.ok) {
        throw new BadRequestException({ error: verificationFailedMessage('澄清答复签名', verification.code), code: 'CLARIFICATION_REPLY_SIGNATURE_INVALID' });
      }
      replySignature = {
        v: 1, payload: canonical, signature: dto.signP7,
        algorithm: 'scca-pkcs7-base64', certSn: binding.certSn,
        certPublicKey: binding.publicKey, // D4 签时快照
        replySha256: crypto.createHash('sha256').update(dto.reply, 'utf8').digest('hex'),
        verifiedAt: new Date().toISOString(),
      };
      replyChannel = 'online';
      // I2：CAS commit 移至业务写成功后（T8——op 先烧会引用一条可能未落库的答复）
      pendingOpCommit = { id: dto.operationId, result: { success: true, projectId, clarificationId: cid } as any };
    } else {
      if (trackSub?.envelopeVersion === 'dual-v3') {
        throw new BadRequestException({ error: '澄清答复须以 U盾 P7 签名签署', code: 'CLARIFICATION_P7_REQUIRED' });
      }
      // ── 旧轨：v1 canonical + SM2 验签（SCCA 全面适配：空签免验照走）──
      // SCCA 全面适配（2026-10-14）：旧轨免签——signature/certSn 空则跳过证书校验与验签
      let cert: { certSn: string; publicKey: string } | null = null;
      if (dto.signature) {
        cert = await this.prisma.supplierCert.findFirst({
          where: { supplierId, certSn: dto.certSn, bindingStatus: 'ACTIVE' },
        });
        if (!cert) {
          throw new BadRequestException({ error: '证书未绑定或已撤销，请先在「证书与U盾」页绑定有效证书', code: 'CERT_NOT_ACTIVE' });
        }
      }
      const canonical = buildClarificationReplyCanonical({
        clarificationId: cid, projectId, supplierId,
        reply: dto.reply, attachments, certSn: dto.certSn ?? '',
      });
      if (dto.signature && !this.signatureService.verify(canonical, dto.signature, cert!.publicKey)) {
        throw new BadRequestException({ error: '电子签名验证失败，请使用绑定证书对最新答复内容重新签名', code: 'CLARIFICATION_REPLY_SIGNATURE_INVALID' });
      }
      replySignature = {
        v: 1, payload: canonical, signature: dto.signature,
        algorithm: 'SM2/SM3', certSn: dto.certSn, verifiedAt: new Date().toISOString(),
      };
      replyChannel = 'online';
    }

    // TOCTOU 防护：assertReplyable 断言与写入之间可能插入第二笔
    // 并发提交——按主键无条件 update 会静默覆盖先到的答复（含签名证据）。
    // 改条件 updateMany：仅 status=待回复 可写，count=0 即已被并发答复 → 409。
    const written = await this.prisma.bidClarification.updateMany({
      where: { id: cid, status: '待回复' },
      data: {
        reply: dto.reply,
        status: '已回复',
        replyChannel,
        replySignature: replySignature as any,
        replyAttachmentIds: attachments.map((a) => ({ fileAssetId: a.fileAssetId, name: a.name, sha256: a.sha256 })),
        replyByName: user.name ?? user.username ?? null,
      },
    });
    if (written.count === 0) {
      throw new ConflictException({ error: '澄清已答复或已关闭，不可重复答复', code: 'CLARIFICATION_ALREADY_REPLIED' });
    }
    if (pendingOpCommit) {
      const commit = await this.prisma.caOperation.updateMany({
        where: { id: pendingOpCommit.id, status: 'PAYLOAD_READY' },
        data: { status: 'COMMITTED', result: pendingOpCommit.result as any },
      });
      if (commit.count === 0) {
        throw new ConflictException({ error: '操作已被提交，请重新发起', code: 'OPERATION_NOT_COMMITTABLE' });
      }
    }
    await this.notificationService.resolveActionableForUser(
      user.sub,
      'BID_CLARIFICATION_CREATED',
      `/bids/${projectId}/clarifications`,
    ).catch(() => {
      // 业务答复已落库；通知清理失败由轮询/运维补偿，不回滚有效签名答复。
    });
    this.gateway?.notifyClarificationReplied(projectId, {
      id: cid, replier: 'supplier', replyPreview: dto.reply.slice(0, 60),
    });
    // updateMany 不回行——重取后剥离签名全串返回
    const refreshed = await this.prisma.bidClarification.findUnique({ where: { id: cid } });
    return this.stripReplySignature(refreshed!);
  }

  /** 私有：答复闸门——存在+寻址本人+待回复+评标中（spec §3.4 reply 流程 1） */
  private async assertReplyable(projectId: string, cid: string, supplierId: string) {
    const clar = await this.prisma.bidClarification.findFirst({
      where: { id: cid, projectId, type: 'clarification' },
    });
    if (!clar) throw new BadRequestException({ error: '澄清不存在或不属于此项目', code: 'CLARIFICATION_NOT_IN_PROJECT' });
    if (clar.supplierId !== supplierId) throw new ForbiddenException({ error: '该澄清并非寻址到贵司', code: 'NOT_CLARIFICATION_TARGET' });
    if (clar.status !== '待回复') throw new ConflictException({ error: '澄清已答复或已关闭，不可重复答复', code: 'CLARIFICATION_ALREADY_REPLIED' });
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { stage: true } });
    if (!project || project.stage !== 'EVALUATING') {
      throw new ConflictException({ error: '仅评标进行中的项目可答复澄清', code: 'STAGE_NOT_EVALUATING' });
    }
    return clar;
  }

  /** 私有：附件归属校验——须为本司上传的 clarification_reply 类目（spec §3.4 流程 2） */
  private async loadOwnedAttachments(attachmentIds: string[], supplierUserId: string) {
    if (attachmentIds.length === 0) return [];
    const assets = await this.prisma.fileAsset.findMany({ where: { id: { in: attachmentIds } } });
    const byId = new Map(assets.map((a) => [a.id, a]));
    return attachmentIds.map((id) => {
      const a = byId.get(id);
      if (!a || a.category !== 'clarification_reply' || a.uploaderId !== supplierUserId) {
        throw new BadRequestException({ error: `附件不可用或非本司上传：${id}`, code: 'ATTACHMENT_INVALID' });
      }
      return { fileAssetId: a.id, sha256: a.sha256, name: a.originalName };
    });
  }

  /** 私有：对外响应剥离 payload 全串，只留摘要 */
  private stripReplySignature<T extends { replySignature: unknown }>(row: T) {
    const sig = row.replySignature as { algorithm?: string; certSn?: string; verifiedAt?: string } | null;
    return { ...row, replySignature: sig ? { algorithm: sig.algorithm, certSn: sig.certSn, verifiedAt: sig.verifiedAt } : null };
  }
}
