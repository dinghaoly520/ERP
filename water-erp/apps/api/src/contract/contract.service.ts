import { NotificationService } from '../notification/notification.service';
import { renderNotificationPayload } from '@water-erp/shared';
import { Injectable, BadRequestException, ConflictException, NotFoundException, Logger } from '@nestjs/common';
import { Document, Packer } from 'docx';
import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { htmlToDocxChildren } from '../project-management/docx/html-to-docx.converter';
import { checkContractConsistency, type AwardSource, type ConsistencyResult } from './contract-consistency';
import { buildStandardFileName } from '@water-erp/shared';
import type { CompanyWhere } from '../company/company-scope';

/**
 * C2/C3（GB/T 43711 7.5.4 + 7.6）：采购合同订立、履行与验收。
 * 状态机：drafting → internal_review → approved_for_signing → signed → performing → accepted | terminated。
 * 签署前置：一致性校验（7.5.4.3）必须通过（线下成交则人工确认留痕）。
 */

const CONTRACT_STATUSES = [
  'drafting', 'internal_review', 'approved_for_signing', 'signed', 'performing', 'accepted', 'terminated',
] as const;
/** 履约节点类型：milestone 是通用节点（培训/质保/保险等归不上前三类的），2026-12-25 合同履约新增 */
const FULFILLMENT_TYPES = ['delivery', 'payment', 'acceptance', 'milestone'] as const;
const FULFILLMENT_TYPE_LABEL = FULFILLMENT_TYPES.join('|');
const CLOSED_CONTRACT_STATUSES = ['accepted', 'terminated'] as const;

type CompanyFilter = CompanyWhere;
type ContractActor = { userId: string; username?: string } & CompanyFilter;

/** 履约节点初查时顺带取的合同列：履约闸门（状态/签署版）＋到期提醒消解（项目管理项）＋重开前置（合同步骤） */
const FULFILLMENT_CONTRACT_SELECT = {
  id: true, status: true, supplierId: true, signedAssetId: true, projectManagementItemId: true,
};
/** 已完成节点的锁定文案：完成即履行事实，凭证与内容都不可覆盖、不可删除（重开另走 status:'pending'） */
const FULFILLMENT_LOCKED_MESSAGE = '履约节点已完成，凭证和节点内容均不可覆盖';
/** 可删的节点状态：待履约、异常（异常视同已处置，拆分有误的节点从这里删掉） */
const DELETABLE_FULFILLMENT_STATUSES = ['pending', 'exception'] as const;

/** 合同履约「确认生成」请求体（核对表核对后的节点；source 为 AI 提案来源留痕：提示词版本、正本附件） */
export interface BatchFulfillmentDto {
  items: Array<{ type: string; title: string; dueDate?: string | null; note?: string }>;
  source?: { promptVersion?: string; masterAttachmentId?: string };
}

@Injectable()
export class ContractService {
  private readonly logger = new Logger(ContractService.name);

  constructor(
    private prisma: PrismaService,
    private storage: StorageService,
    private notifications: NotificationService,
  ) {}

  /**
   * 新挂接的合同附件必须来自当前操作者的合同文档上传，并且尚未被其他合同引用。
   * 同一合同内允许复用，以支持签署件/履约件在本合同证据链中关联。
   */
  private async assertContractDocumentAsset(
    assetId: string,
    contractId: string,
    actor: ContractActor,
    db: any = this.prisma,
  ) {
    const normalizedAssetId = assetId.trim();
    const asset = normalizedAssetId
      ? await db.fileAsset.findFirst({
          where: {
            id: normalizedAssetId,
            category: 'contract_document',
            uploaderId: actor.userId,
          },
          select: { id: true },
        })
      : null;
    if (!asset) {
      throw new BadRequestException({ error: '合同附件不存在或文件分类不正确', code: 'CONTRACT_ASSET_INVALID' });
    }

    const [otherContract, otherFulfillment, awardLetter] = await Promise.all([
      db.contract.findFirst({
        where: {
          id: { not: contractId },
          OR: [{ draftAssetId: asset.id }, { signedAssetId: asset.id }],
        },
        select: { id: true, supplierId: true },
      }),
      db.contractFulfillment.findFirst({
        where: { proofAssetId: asset.id, contractId: { not: contractId } },
        select: { id: true, contractId: true },
      }),
      db.awardLetterDelivery.findFirst({
        where: { letterAssetId: asset.id },
        select: { id: true, supplierId: true },
      }),
    ]);
    if (otherContract || otherFulfillment || awardLetter) {
      throw new ConflictException({
        error: '该附件已用于其他合同，不可跨供应商或跨合同重复挂接',
        code: 'CONTRACT_ASSET_ALREADY_BOUND',
      });
    }
    return asset.id;
  }

  /** 验证已挂在当前合同节点上的存量证据，不再要求当前操作人是原上传者。 */
  private async assertExistingContractDocumentAsset(assetId: string, db: any = this.prisma) {
    const asset = await db.fileAsset.findFirst({
      where: { id: assetId, category: 'contract_document' },
      select: { id: true },
    });
    if (!asset) {
      throw new BadRequestException({
        error: '合同或履约证明附件不存在或文件分类不正确',
        code: 'CONTRACT_ASSET_INVALID',
      });
    }
    return asset.id;
  }

  private assertContractNotClosed(status: string) {
    if ((CLOSED_CONTRACT_STATUSES as readonly string[]).includes(status)) {
      throw new ConflictException({
        error: '合同已验收办结或终止，不可再修改履约记录',
        code: 'CONTRACT_CLOSED',
      });
    }
  }

  private companyWhere(companyFilter: CompanyFilter): CompanyFilter {
    return companyFilter.companyId ? { companyId: companyFilter.companyId } : {};
  }

  private assertContractCanPerform(status: string, signedAssetId?: string | null) {
    this.assertContractNotClosed(status);
    if (!['signed', 'performing'].includes(status)) {
      throw new BadRequestException({
        error: '合同签署后方可登记或修改履约节点',
        code: 'BAD_STATUS',
      });
    }
    this.assertSignedEvidence(signedAssetId);
  }

  private assertSignedEvidence(signedAssetId?: string | null) {
    if (!signedAssetId) {
      throw new BadRequestException({
        error: '合同缺少可核验的签署版文件，不可继续流转',
        code: 'SIGNED_ASSET_REQUIRED',
      });
    }
  }

  private async enrichFulfillmentProofAssets(contracts: any[]) {
    const proofAssetIds = contracts.flatMap((contract) => contract.fulfillments ?? [])
      .map((fulfillment: any) => fulfillment.proofAssetId)
      .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0);
    const signedAssetIds = contracts
      .map((contract) => contract.signedAssetId)
      .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0);
    const assetIds = Array.from(new Set([...proofAssetIds, ...signedAssetIds]));
    const assets = assetIds.length > 0
      ? await this.prisma.fileAsset.findMany({
          where: { id: { in: assetIds } },
          select: {
            id: true,
            originalName: true,
            size: true,
            sha256: true,
            mimeType: true,
            createdAt: true,
          },
        })
      : [];
    const assetById = new Map(assets.map((asset) => [asset.id, asset]));
    // 免凭证口径透出（2026-12-25 修复轮 1）：节点由「合同履约」按合同正本拆分生成的合同（来源留痕键
    // contract_perf_source:<合同> 存在）置 done 不要求履约证明——页面据此决定「已完成」要不要凭证。一次批量查；
    // 查不到／出错按 false（页面退回要凭证，接口闸兜底，见 updateFulfillment）
    const proofExemptIds = await this.performanceSourceContractIds(contracts.map((contract: any) => contract?.id));
    return contracts.map((contract) => ({
      ...contract,
      proofExempt: proofExemptIds.has(contract.id),
      signedAsset: contract.signedAssetId
        ? assetById.get(contract.signedAssetId) ?? null
        : null,
      fulfillments: (contract.fulfillments ?? []).map((fulfillment: any) => ({
        ...fulfillment,
        proofAsset: fulfillment.proofAssetId
          ? assetById.get(fulfillment.proofAssetId) ?? null
          : null,
      })),
    }));
  }

  /** 来源留痕键前缀：batchFulfillments 写、hasPerformanceSource 判免凭证、performanceSourceContractIds 批量透出，三处同一个键 */
  private performanceSourceKey(contractId: string): string {
    return `contract_perf_source:${contractId}`;
  }

  /**
   * 有「合同履约」来源留痕的合同 id（列表／详情透出 proofExempt 用）：按键一次批量查 SystemConfig。
   * best-effort——查不到／出错按一个都没有（页面退回要凭证；真去置 done 时 updateFulfillment 的闸兜底），不拖垮列表。
   */
  private async performanceSourceContractIds(contractIds: unknown[]): Promise<Set<string>> {
    const ids = contractIds.filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (ids.length === 0) return new Set();
    try {
      const rows = await this.prisma.systemConfig.findMany({
        where: { key: { in: ids.map((id) => this.performanceSourceKey(id)) } },
        select: { key: true },
      });
      const found = new Set((rows ?? []).map((row) => row.key));
      return new Set(ids.filter((id) => found.has(this.performanceSourceKey(id))));
    } catch (e) {
      this.logger.warn(
        `[contract-performance] 读取履约来源留痕失败（合同都要按凭证处理）：${e instanceof Error ? e.message : String(e)}`,
      );
      return new Set();
    }
  }

  // ─────────────────────────── 查询 ───────────────────────────

  async list(params: { status?: string; q?: string } & CompanyWhere) {
    const where: any = {};
    if (params.status && CONTRACT_STATUSES.includes(params.status as any)) where.status = params.status;
    if (params.companyId) where.companyId = params.companyId;
    if (params.q) {
      where.OR = [
        { contractCode: { contains: params.q, mode: 'insensitive' } },
        { projectCode: { contains: params.q, mode: 'insensitive' } },
        { supplierName: { contains: params.q, mode: 'insensitive' } },
      ];
    }
    const contracts = await this.prisma.contract.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: { fulfillments: { orderBy: { createdAt: 'desc' } } },
      take: 200,
    });
    return this.enrichFulfillmentProofAssets(contracts);
  }

  /** :3005 项目管理详情合同 tab：按台账项/项目编号取合同 */
  async listByProject(params: { projectManagementItemId?: string; projectCode?: string } & CompanyWhere) {
    if (!params.projectManagementItemId && !params.projectCode) {
      throw new BadRequestException({ error: '缺少项目定位参数', code: 'BAD_PARAMS' });
    }
    const where: any = {};
    if (params.companyId) where.companyId = params.companyId;
    if (params.projectManagementItemId) where.projectManagementItemId = params.projectManagementItemId;
    else if (params.projectCode) where.projectCode = params.projectCode;
    const contracts = await this.prisma.contract.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: { fulfillments: { orderBy: { createdAt: 'desc' } } },
    });
    return this.enrichFulfillmentProofAssets(contracts);
  }

  async get(id: string, companyFilter: CompanyFilter) {
    const contract = await this.prisma.contract.findFirst({
      where: { id, ...companyFilter },
      include: { fulfillments: { orderBy: { createdAt: 'desc' } } },
    });
    if (!contract) throw new NotFoundException({ error: '合同不存在', code: 'NOT_FOUND' });
    const [enriched] = await this.enrichFulfillmentProofAssets([contract]);
    return enriched;
  }

  // ─────────────────────────── C2 订立 ───────────────────────────

  private normalizedSupplierName(value: string) {
    return value.trim().replace(/\s+/g, '').toLocaleLowerCase('zh-CN');
  }

  /** 定位当前公司的线上项目；本公司 PMI 尚无 BidProject 时才返回 null。 */
  private async resolveCreateProject(
    dto: { projectId?: string; projectCode: string; projectManagementItemId?: string },
    companyFilter: CompanyFilter,
  ) {
    const scopedWhere = this.companyWhere(companyFilter);
    const select = {
      id: true,
      projectCode: true,
      projectManagementItemId: true,
      companyId: true,
    } as const;

    if (dto.projectManagementItemId) {
      const item = await this.prisma.projectManagementItem.findFirst({
        where: { id: dto.projectManagementItemId, ...scopedWhere },
        select: { id: true },
      });
      if (!item) {
        throw new NotFoundException({ error: '项目不存在', code: 'PROJECT_NOT_FOUND' });
      }
    }

    if (dto.projectId) {
      const project = await this.prisma.bidProject.findFirst({
        where: {
          id: dto.projectId,
          ...(dto.projectManagementItemId ? { projectManagementItemId: dto.projectManagementItemId } : {}),
          ...scopedWhere,
        },
        select,
      });
      if (!project) {
        throw new NotFoundException({ error: '项目不存在', code: 'PROJECT_NOT_FOUND' });
      }
      return project;
    }

    if (dto.projectManagementItemId) {
      return this.prisma.bidProject.findFirst({
        where: { projectManagementItemId: dto.projectManagementItemId, ...scopedWhere },
        orderBy: [{ round: 'desc' }, { createdAt: 'desc' }],
        select,
      });
    }

    return this.prisma.bidProject.findFirst({
      where: { projectCode: dto.projectCode.trim(), ...scopedWhere },
      select,
    });
  }

  /** 评审结果/通知书中存的是 BidSupplier.id，须继续解引用户门户使用的 Supplier.id。 */
  private async resolveOnlineContractSupplier(
    projectId: string,
    input: { supplierId?: string; supplierName: string },
  ) {
    // 2026-12-08 多家中标：定标事实 winner 集合（可多行；多家中标=多份合同，本方法按
    // 入参 supplierId/supplierName 在集合内匹配一家）；通知书投递按同名校验一致
    const [evaluationRows, delivery] = await Promise.all([
      this.prisma.bidEvaluationResult.findMany({
        where: { projectId, winner: true, disqualified: false },
        orderBy: { rank: 'asc' },
        select: { supplierId: true, supplierName: true },
      }),
      this.prisma.awardLetterDelivery.findFirst({
        where: { projectId, deliveredAt: { not: null } },
        orderBy: { deliveredAt: 'desc' },
        select: { supplierId: true, supplierName: true },
      }),
    ]);
    if (evaluationRows.length > 0 && delivery && !evaluationRows.some((r) => r.supplierId === delivery.supplierId)) {
      throw new ConflictException({
        error: '评标结果与中标通知书中的中标人不一致',
        code: 'CONTRACT_AWARD_CONFLICT',
      });
    }
    // 单家（集合唯一或无集合时回退投递行）直接取该家；多家时按入参供应商名称在集合内匹配
    //（input.supplierId 是门户 Supplier id、结果行存 BidSupplier id，不同域——id 校验留在下方
    //  bidSupplier 解析之后既有Mismatch闸）
    const winner = evaluationRows.length <= 1
      ? (evaluationRows[0] ?? delivery)
      : evaluationRows.find((r) => this.normalizedSupplierName(r.supplierName) === this.normalizedSupplierName(input.supplierName));
    if (!winner) {
      if (evaluationRows.length > 1) {
        throw new ConflictException({
          error: '本项目为多家并列中标，请指明合同供应商（须为中标人之一）',
          code: 'CONTRACT_SUPPLIER_AMBIGUOUS',
        });
      }
      throw new ConflictException({
        error: '线上项目尚未形成可核验的成交结果',
        code: 'CONTRACT_AWARD_NOT_FOUND',
      });
    }

    const bidSupplier = await this.prisma.bidSupplier.findFirst({
      where: { id: winner.supplierId, projectId },
      select: {
        id: true,
        supplierId: true,
        supplierName: true,
        supplier: { select: { id: true, name: true } },
      },
    });
    if (!bidSupplier?.supplierId || !bidSupplier.supplier) {
      throw new ConflictException({
        error: '线上中标人尚未关联供应商门户主体',
        code: 'CONTRACT_SUPPLIER_UNLINKED',
      });
    }

    if ((input.supplierId && input.supplierId !== bidSupplier.supplierId)
      || this.normalizedSupplierName(input.supplierName) !== this.normalizedSupplierName(winner.supplierName)) {
      throw new BadRequestException({
        error: '合同供应商与线上成交结果不一致',
        code: 'CONTRACT_SUPPLIER_MISMATCH',
      });
    }
    return { supplierId: bidSupplier.supplierId, supplierName: winner.supplierName.trim() };
  }

  async create(dto: {
    projectId?: string; projectCode: string; projectManagementItemId?: string;
    supplierId?: string; supplierName: string;
    contractType?: string; amount?: number; signDeadline?: string;
    keyTerms?: Record<string, any>;
  }, stamp: { companyId?: string; companyName?: string }) {
    if (!dto.projectCode?.trim() || !dto.supplierName?.trim()) {
      throw new BadRequestException({ error: '项目编号与中标人必填', code: 'BAD_PARAMS' });
    }

    const project = await this.resolveCreateProject(dto, stamp);
    let supplier = { supplierId: dto.supplierId, supplierName: dto.supplierName.trim() };
    if (project) {
      supplier = await this.resolveOnlineContractSupplier(project.id, dto);
    } else if (dto.supplierId) {
      const knownSupplier = await this.prisma.supplier?.findUnique({
        where: { id: dto.supplierId },
        select: { id: true, name: true },
      });
      if (!knownSupplier
        || this.normalizedSupplierName(knownSupplier.name) !== this.normalizedSupplierName(dto.supplierName)) {
        throw new BadRequestException({
          error: '合同供应商与供应商库主体不一致',
          code: 'CONTRACT_SUPPLIER_MISMATCH',
        });
      }
    }

    const contractCode = await this.nextContractCode();
    return this.prisma.contract.create({
      data: {
        contractCode,
        projectId: project?.id ?? null,
        projectCode: dto.projectCode.trim(),
        projectManagementItemId: dto.projectManagementItemId ?? null,
        supplierId: supplier.supplierId ?? 'offline-' + Date.now(), // 明确无线上项目的线下成交可无库内供应商
        supplierName: supplier.supplierName,
        contractType: dto.contractType === 'order' ? 'order' : 'standard',
        amount: dto.amount != null ? dto.amount : null,
        signDeadline: dto.signDeadline ? new Date(dto.signDeadline) : null,
        keyTerms: (dto.keyTerms as any) ?? null,
        companyId: stamp.companyId ?? null,
        companyName: stamp.companyName ?? null,
      },
    });
  }

  /** 一致性校验（7.5.4.3）：线上评审 → 通知书 → 公告三源择一 */
  async runConsistency(id: string, companyFilter: CompanyFilter): Promise<ConsistencyResult> {
    const scopedWhere = this.companyWhere(companyFilter);
    const contract = await this.get(id, scopedWhere);

    const source = await this.resolveAwardSource(contract);
    const result = checkContractConsistency(
      { supplierName: contract.supplierName, amount: contract.amount != null ? Number(contract.amount) : null },
      source,
    );
    const updated = await this.prisma.contract.updateMany({
      where: { id, ...scopedWhere },
      data: { consistencyResult: result as any },
    });
    if (updated.count !== 1) {
      throw new NotFoundException({ error: '合同不存在', code: 'NOT_FOUND' });
    }
    return result;
  }

  private async resolveAwardSource(contract: { projectId: string | null; projectCode: string }): Promise<AwardSource> {
    // ① 线上定标事实（2026-12-08 多家中标：winner 集合首位）
    if (contract.projectId) {
      const evaluation = await this.prisma.bidEvaluationResult.findFirst({
        where: { projectId: contract.projectId, winner: true },
        orderBy: { rank: 'asc' },
        select: { supplierName: true, bidPrice: true },
      });
      if (evaluation) return { from: 'evaluation', supplierName: evaluation.supplierName, price: evaluation.bidPrice != null ? Number(evaluation.bidPrice) : null };
      // ② 成交通知书
      const letter = await this.prisma.awardLetterDelivery.findFirst({
        where: { projectId: contract.projectId },
        select: { content: true, supplierName: true },
      });
      if (letter) {
        const content = (letter.content as Record<string, any>) ?? {};
        return {
          from: 'award_letter',
          supplierName: content.winner?.supplierName ?? content.winnerName ?? letter.supplierName,
          price: content.winner?.price ?? content.price ?? content.amount ?? null,
        };
      }
    }
    // ③ 成交公告/预成交公示（登记制）
    const announcement = await this.prisma.announcement.findFirst({
      where: { relatedProjectCode: contract.projectCode, type: { in: ['WIN_NOTICE', 'PRE_WIN_NOTICE'] } },
      orderBy: { createdAt: 'desc' },
      select: { metadata: true },
    });
    if (announcement) {
      const meta = (announcement.metadata as Record<string, any>) ?? {};
      return {
        from: 'announcement',
        supplierName: meta.winner?.supplierName ?? null,
        price: meta.winner?.price ?? meta.amount ?? null,
      };
    }
    return { from: 'none' };
  }

  /** 草拟 → 提交内审 */
  async submitReview(id: string, operator: ContractActor) {
    const scopedWhere = this.companyWhere(operator);
    const contract = await this.get(id, scopedWhere);
    if (contract.status !== 'drafting') {
      throw new BadRequestException({ error: '仅草拟状态可提交内审', code: 'BAD_STATUS' });
    }
    // 提交内审即先跑一次一致性校验（结果随合同带给内审）
    await this.runConsistency(id, scopedWhere);
    const claimed = await this.prisma.contract.updateMany({
      where: { id, ...scopedWhere, status: 'drafting' },
      data: { status: 'internal_review' },
    });
    if (claimed.count !== 1) {
      throw new ConflictException({ error: '合同状态已变更，请刷新后重试', code: 'CONTRACT_VERSION_CHANGED' });
    }
    return this.get(id, scopedWhere);
  }

  /** 内审（审计法务部）：通过→待登记签署；驳回→回草拟（reviewNote 必填） */
  async review(id: string, dto: { approved: boolean; note?: string }, operator: ContractActor) {
    const scopedWhere = this.companyWhere(operator);
    const contract = await this.get(id, scopedWhere);
    if (contract.status !== 'internal_review') {
      throw new BadRequestException({ error: '合同不在内审状态', code: 'BAD_STATUS' });
    }
    if (!dto.approved && !dto.note?.trim()) {
      throw new BadRequestException({ error: '驳回必须填写内审意见', code: 'NOTE_REQUIRED' });
    }
    // 7.5.4.3 闸门与 sign() 同口径：内审通过前必须先过一致性校验；
    // 通过后仅转待签署，由 sign() 在签署件齐备时落已签署。
    if (dto.approved) {
      const consistency = (contract.consistencyResult as ConsistencyResult | null) ?? null;
      if (!consistency) {
        throw new BadRequestException({ error: '请先运行一致性校验（7.5.4.3）', code: 'CONSISTENCY_REQUIRED' });
      }
      if (!consistency.consistent) {
        throw new BadRequestException({
          error: `合同与成交记录不一致：${consistency.issues.map(i => `${i.field} 应为 ${i.expected} 实为 ${i.actual}`).join('；')}`,
          code: 'CONSISTENCY_FAILED',
        });
      }
    }
    const claimed = await this.prisma.contract.updateMany({
      where: { id, ...scopedWhere, status: 'internal_review', updatedAt: contract.updatedAt },
      data: {
        status: dto.approved ? 'approved_for_signing' : 'drafting',
        signedAt: null,
        reviewNote: dto.note?.trim() || contract.reviewNote,
      },
    });
    if (claimed.count !== 1) {
      throw new ConflictException({ error: '合同状态已变更，请刷新后重试', code: 'CONTRACT_VERSION_CHANGED' });
    }
    // 内审通过 → 知会中标供应商配合签署（2026-09-26 补齐：合同环节此前零通知）
    if (dto.approved) {
      const supplierUser = await this.prisma.supplier?.findUnique({
        where: { id: contract.supplierId },
        select: { userId: true },
      }).catch(() => null);
      if (supplierUser?.userId) {
        const tpl = renderNotificationPayload('CONTRACT_READY_TO_SIGN', { projectName: contract.contractCode, projectId: contract.projectId ?? undefined })!;
        void this.notifications?.create({ userId: supplierUser.userId, type: 'CONTRACT_READY_TO_SIGN', ...tpl }).catch(() => {});
      }
    }
    return this.get(id, scopedWhere);
  }

  /** 登记/修正签署（线下已签回扫） */
  async sign(
    id: string,
    dto: { signedAssetId?: string; signedAt?: string },
    actor: ContractActor,
  ) {
    const scopedWhere = this.companyWhere(actor);
    const contract = await this.get(id, scopedWhere);
    this.assertContractNotClosed(contract.status);
    if (!['approved_for_signing', 'signed'].includes(contract.status)) {
      throw new BadRequestException({ error: '合同须先提交并通过内审', code: 'BAD_STATUS' });
    }
    // 7.5.4.3 闸门：签署前必须有一致性结果且通过（或线下人工确认）
    const consistency = (contract.consistencyResult as ConsistencyResult | null) ?? null;
    if (!consistency) {
      throw new BadRequestException({ error: '请先运行一致性校验（7.5.4.3）', code: 'CONSISTENCY_REQUIRED' });
    }
    if (!consistency.consistent) {
      throw new BadRequestException({
        error: `合同与成交记录不一致：${consistency.issues.map(i => `${i.field} 应为 ${i.expected} 实为 ${i.actual}`).join('；')}`,
        code: 'CONSISTENCY_FAILED',
      });
    }
    const requestedSignedAssetId = dto.signedAssetId?.trim() || undefined;
    if (!requestedSignedAssetId && !contract.signedAssetId) {
      this.assertSignedEvidence(null);
    }
    return this.prisma.$transaction(async (tx) => {
      const signedAssetId = requestedSignedAssetId
        ? await this.assertContractDocumentAsset(requestedSignedAssetId, id, actor, tx)
        : contract.signedAssetId;
      const signedAt = dto.signedAt ? new Date(dto.signedAt) : new Date();
      const claimed = await tx.contract.updateMany({
        where: {
          id,
          ...scopedWhere,
          status: { in: ['approved_for_signing', 'signed'] },
          updatedAt: contract.updatedAt,
        },
        data: {
          status: 'signed',
          signedAt,
          signedAssetId,
        },
      });
      if (claimed.count !== 1) {
        const current = await tx.contract.findFirst({
          where: { id, ...scopedWhere },
          select: { status: true, signedAssetId: true },
        });
        if (!current) throw new NotFoundException({ error: '合同不存在', code: 'NOT_FOUND' });
        this.assertContractNotClosed(current.status);
        throw new ConflictException({ error: '合同版本已变更，请刷新后重试', code: 'CONTRACT_VERSION_CHANGED' });
      }
      await tx.auditLog.create({
        data: {
          userId: actor.userId,
          action: 'CONTRACT_SIGNED',
          resourceType: 'Contract',
          resourceId: id,
          details: {
            username: actor.username ?? null,
            fromStatus: contract.status,
            toStatus: 'signed',
            signedAssetId: signedAssetId ?? contract.signedAssetId ?? null,
            signedAt,
          },
        },
      });
      const updated = await tx.contract.findUnique({ where: { id } });
      if (!updated) throw new NotFoundException({ error: '合同不存在', code: 'NOT_FOUND' });
      return updated;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }).then(async updated => {
      // 签署完成=「待签署」待办办结（带 projectId 形态精确消解，2026-11-02 他端待办对账）
      if (updated.projectId) {
        this.notifications
          ?.resolveActionable('CONTRACT_READY_TO_SIGN', `/contracts?projectId=${updated.projectId}`)
          .catch(() => {});
      }
      // 签署登记完成 → 知会供应商合同生效（fire-and-forget，不阻塞主流程）
      const supplierUser = await this.prisma.supplier?.findUnique({
        where: { id: updated.supplierId },
        select: { userId: true },
      }).catch(() => null);
      if (supplierUser?.userId) {
        const tpl = renderNotificationPayload('CONTRACT_SIGNED', { projectName: updated.contractCode })!;
        void this.notifications?.create({ userId: supplierUser.userId, type: 'CONTRACT_SIGNED', ...tpl }).catch(() => {});
      }
      return updated;
    });
  }

  /** 合同公告（7.5.4.5 宜公开） */
  /** 合同公告发布已下线（2026-10-23 用户裁定）——保留端点返回明确错误，防旧入口/脚本误触 */
  async publishContractNotice(_id: string, _companyFilter: CompanyFilter) {
    throw new BadRequestException({
      error: '合同公告已下线：合同/履行结果信息不再通过公告发布（2026-10-23 用户裁定）',
      code: 'CONTRACT_NOTICE_DISABLED',
    });
  }

  /** 合同文本草稿 DOCX（keyTerms → HTML → docx，复用 project-management 转换器） */
  async generateDraftDocx(id: string, uploaderId: string | undefined, companyFilter: CompanyFilter) {
    const scopedWhere = this.companyWhere(companyFilter);
    const contract = await this.get(id, scopedWhere);
    const terms = (contract.keyTerms as Record<string, any>) ?? {};
    const html = [
      `<h2>采购合同（草稿）</h2>`,
      `<p>合同编号：${contract.contractCode}；项目编号：${contract.projectCode}。</p>`,
      `<p>甲方（采购人）：${contract.companyName ?? '（采购人）'}；乙方（成交供应商）：${contract.supplierName}。</p>`,
      `<p>合同价款：${contract.amount != null ? `¥${Number(contract.amount).toLocaleString('zh-CN')}元` : '（待商定）'}。</p>`,
      `<p>采购标的：${terms.subject ?? '（见采购文件）'}。</p>`,
      `<p>数量：${terms.quantity ?? '—'}；质量标准：${terms.quality ?? '按采购文件约定'}。</p>`,
      `<p>履行期限：${terms.period ?? '—'}；履行地点与方式：${terms.place ?? '—'}。</p>`,
      `<p>违约责任：${terms.breach ?? '按采购文件及法律法规约定'}。</p>`,
      `<p>争议解决：${terms.dispute ?? '协商不成向有管辖权的人民法院起诉'}。</p>`,
      `<p>本草稿由系统按关键条款生成（GB/T 43711 7.5.4.2），签署版以双方用印文本为准。</p>`,
    ].join('');

    const doc = new Document({ sections: [{ properties: {}, children: htmlToDocxChildren(html) }] });
    const buffer = Buffer.from(await Packer.toBuffer(doc));
    const objectKey = `contracts/${contract.id}/draft-${Date.now()}.docx`;
    await this.storage.upload(objectKey, buffer, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    const asset = await this.prisma.fileAsset.create({
      data: {
        key: objectKey,
        originalName: buildStandardFileName({ code: contract.contractCode, name: contract.projectCode, docType: '合同草稿' }),
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size: buffer.length,
        sha256: createHash('sha256').update(buffer).digest('hex'),
        category: 'contract_document',
        uploaderId: uploaderId ?? null,
      },
    });
    const attached = await this.prisma.contract.updateMany({
      where: { id, ...scopedWhere, updatedAt: contract.updatedAt },
      data: { draftAssetId: asset.id },
    });
    if (attached.count !== 1) {
      throw new ConflictException({ error: '合同版本已变更，请刷新后重试', code: 'CONTRACT_VERSION_CHANGED' });
    }
    return { fileAssetId: asset.id, objectKey, size: buffer.length };
  }

  // ─────────────────────────── C3 履行与验收 ───────────────────────────

  async addFulfillment(id: string, dto: {
    type: string; title: string; dueDate?: string; amount?: number; note?: string;
  }, actor: ContractActor) {
    if (!FULFILLMENT_TYPES.includes(dto.type as any)) {
      throw new BadRequestException({ error: `节点类型不合法（${FULFILLMENT_TYPE_LABEL}）`, code: 'BAD_TYPE' });
    }
    if (!dto.title?.trim()) throw new BadRequestException({ error: '请填写节点名称', code: 'BAD_PARAMS' });
    const scopedWhere = this.companyWhere(actor);
    const contract = await this.get(id, scopedWhere);
    this.assertContractCanPerform(contract.status, contract.signedAssetId);

    return this.prisma.$transaction(async (tx) => {
      const claimed = await tx.contract.updateMany({
        where: {
          id,
          ...scopedWhere,
          status: { in: ['signed', 'performing'] },
          updatedAt: contract.updatedAt,
        },
        data: { status: 'performing' },
      });
      if (claimed.count !== 1) {
        const current = await tx.contract.findFirst({
          where: { id, ...scopedWhere },
          select: { status: true, signedAssetId: true },
        });
        if (!current) throw new NotFoundException({ error: '合同不存在', code: 'NOT_FOUND' });
        this.assertContractCanPerform(current.status, current.signedAssetId);
        throw new ConflictException({ error: '合同版本已变更，请刷新后重试', code: 'CONTRACT_VERSION_CHANGED' });
      }

      const fulfillment = await tx.contractFulfillment.create({
        data: {
          contractId: id,
          type: dto.type,
          title: dto.title.trim(),
          dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
          amount: dto.amount != null ? dto.amount : null,
          note: dto.note?.trim() || null,
        },
      });
      await tx.auditLog.create({
        data: {
          userId: actor.userId,
          action: 'CONTRACT_FULFILLMENT_ADDED',
          resourceType: 'ContractFulfillment',
          resourceId: fulfillment.id,
          details: {
            username: actor.username ?? null,
            contractId: id,
            fromStatus: contract.status,
            toStatus: 'performing',
            fulfillmentType: dto.type,
          },
        },
      });
      return fulfillment;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  /**
   * 合同履约「确认生成」（2026-12-25 spec docs/superpowers/specs/2026-12-25-contract-performance-design.md）：
   * 校验拆出的履约节点提案经经办在核对表核对后，一次事务落成台账节点。**仅当该合同尚无任何节点时可用**——
   * 提案只用于首次生成，重新校验会覆盖提案，若允许再生成就会把已完成的进度清掉；追加走 addFulfillment。
   * 字段校验与 addFulfillment 同一把尺（逐条先校完再动库，任一条不合法整批不落）。
   * 来源留痕（提示词版本／正本附件／生成时刻）落 SystemConfig `contract_perf_source:<contractId>`，事务外 best-effort。
   */
  async batchFulfillments(id: string, dto: BatchFulfillmentDto, actor: ContractActor): Promise<{ created: number }> {
    const items = Array.isArray(dto?.items) ? dto.items : [];
    if (items.length === 0) {
      throw new BadRequestException({ error: '请至少提供一条履约节点', code: 'BAD_PARAMS' });
    }
    const rows = items.map((item, index) => {
      if (!FULFILLMENT_TYPES.includes(item?.type as any)) {
        throw new BadRequestException({
          error: `第 ${index + 1} 条：节点类型不合法（${FULFILLMENT_TYPE_LABEL}）`,
          code: 'BAD_TYPE',
        });
      }
      const title = (item?.title ?? '').trim();
      if (!title) {
        throw new BadRequestException({ error: `第 ${index + 1} 条：请填写节点名称`, code: 'BAD_PARAMS' });
      }
      const dueDate = item.dueDate ? new Date(item.dueDate) : null;
      if (dueDate && Number.isNaN(dueDate.getTime())) {
        throw new BadRequestException({ error: `第 ${index + 1} 条：到期日无法识别`, code: 'BAD_PARAMS' });
      }
      return {
        contractId: id,
        type: item.type,
        title,
        dueDate,
        note: item.note?.trim() || null,
      };
    });

    const scopedWhere = this.companyWhere(actor);
    const contract = await this.get(id, scopedWhere);
    this.assertContractCanPerform(contract.status, contract.signedAssetId);
    const existing = await this.prisma.contractFulfillment.count({ where: { contractId: id } });
    if (existing > 0) {
      throw new ConflictException({
        error: '该合同已生成履约节点，追加请用单条新增',
        code: 'PERFORMANCE_ALREADY_GENERATED',
      });
    }

    const created = await this.prisma.$transaction(async (tx) => {
      // 乐观锁同 addFulfillment：按读取时的 updatedAt 占位，两个并发「确认生成」只有一个能过
      const claimed = await tx.contract.updateMany({
        where: {
          id,
          ...scopedWhere,
          status: { in: ['signed', 'performing'] },
          updatedAt: contract.updatedAt,
        },
        data: { status: 'performing' },
      });
      if (claimed.count !== 1) {
        const current = await tx.contract.findFirst({
          where: { id, ...scopedWhere },
          select: { status: true, signedAssetId: true },
        });
        if (!current) throw new NotFoundException({ error: '合同不存在', code: 'NOT_FOUND' });
        this.assertContractCanPerform(current.status, current.signedAssetId);
        throw new ConflictException({ error: '合同版本已变更，请刷新后重试', code: 'CONTRACT_VERSION_CHANGED' });
      }

      const result = await tx.contractFulfillment.createMany({ data: rows });
      await tx.auditLog.create({
        data: {
          userId: actor.userId,
          action: 'CONTRACT_FULFILLMENT_ADDED',
          resourceType: 'Contract',
          resourceId: id,
          details: {
            username: actor.username ?? null,
            contractId: id,
            batch: true,
            count: result.count,
            fromStatus: contract.status,
            toStatus: 'performing',
            source: dto.source ?? null,
          },
        },
      });
      return result.count;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

    // 来源留痕在事务外：写不进只是少了溯源信息，不能让已建好的节点跟着报错（重试会撞「已生成」）
    const sourceKey = this.performanceSourceKey(id);
    const sourceValue = JSON.stringify({ at: new Date().toISOString(), ...dto.source });
    await this.prisma.systemConfig.upsert({
      where: { key: sourceKey },
      create: { key: sourceKey, value: sourceValue, updatedBy: actor.userId },
      update: { value: sourceValue, updatedBy: actor.userId },
    }).catch((e) => {
      this.logger.warn(`[contract-performance] 履约节点来源留痕写入失败 合同=${id}: ${String(e?.message ?? e)}`);
    });
    return { created };
  }

  /**
   * 更新履约节点（合同履约 2026-12-25 扩）：确认完成／标记异常／恢复待履约／重开／编辑内容／凭证与备注。
   *  - 已完成节点锁定（凭证与内容都不可覆盖）；唯一例外是重开（status:'pending'）：回到待履约、清完成时间
   *    （已挂的履约证明不摘——重新完成时可沿用或换新），前提是项目管理项「合同」步骤尚未完成（assertContractStepOpen）；
   *  - 待履约／异常节点可编辑名称、到期日（null=清除）、类型，字段校验与新增同一把尺；
   *  - 完成须有履约证明——例外是按合同正本拆分生成过节点的合同（来源留痕 contract_perf_source:<合同> 存在），
   *    这类节点本就来自合同条款，完成只登记事实、凭证可后补；既有台账合同维持 FULFILLMENT_PROOF_REQUIRED 硬要求。
   */
  async updateFulfillment(contractId: string, fulfillmentId: string, dto: {
    status?: string; doneDate?: string; amount?: number; proofAssetId?: string; note?: string;
    /** 节点内容编辑（待履约/异常态可改；已完成态随重开一并生效） */
    title?: string; dueDate?: string | null; type?: string;
  }, actor: ContractActor) {
    const scopedWhere = this.companyWhere(actor);
    const fulfillment = await this.prisma.contractFulfillment.findFirst({
      where: { id: fulfillmentId, contractId, contract: scopedWhere },
      include: { contract: { select: FULFILLMENT_CONTRACT_SELECT } },
    });
    if (!fulfillment) throw new NotFoundException({ error: '履行节点不存在', code: 'NOT_FOUND' });
    this.assertContractCanPerform(fulfillment.contract.status, fulfillment.contract.signedAssetId);
    const reopening = fulfillment.status === 'done' && dto.status === 'pending';
    if (fulfillment.status === 'done' && !reopening) {
      throw new ConflictException({ error: FULFILLMENT_LOCKED_MESSAGE, code: 'FULFILLMENT_LOCKED' });
    }
    if (reopening) {
      await this.assertContractStepOpen(fulfillment.contract.projectManagementItemId);
    }
    if (dto.type !== undefined && !FULFILLMENT_TYPES.includes(dto.type as any)) {
      throw new BadRequestException({ error: `节点类型不合法（${FULFILLMENT_TYPE_LABEL}）`, code: 'BAD_TYPE' });
    }
    if (dto.title !== undefined && !dto.title?.trim()) {
      throw new BadRequestException({ error: '请填写节点名称', code: 'BAD_PARAMS' });
    }
    let dueDate: Date | null | undefined;
    if (dto.dueDate !== undefined) {
      dueDate = dto.dueDate ? new Date(dto.dueDate) : null;
      if (dueDate && Number.isNaN(dueDate.getTime())) {
        throw new BadRequestException({ error: '到期日无法识别', code: 'BAD_PARAMS' });
      }
    }
    let proofExempt = false;
    if (dto.status === 'done' && !dto.proofAssetId?.trim() && !fulfillment.proofAssetId) {
      if (await this.hasPerformanceSource(contractId)) {
        proofExempt = true;
      } else {
        throw new BadRequestException({
          error: '完成履约节点前必须上传履约证明',
          code: 'FULFILLMENT_PROOF_REQUIRED',
        });
      }
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      let proofAssetId: string | undefined;
      const requestedProofAssetId = dto.proofAssetId?.trim() || undefined;
      if (requestedProofAssetId && requestedProofAssetId === fulfillment.proofAssetId) {
        proofAssetId = await this.assertExistingContractDocumentAsset(requestedProofAssetId, tx);
      } else if (requestedProofAssetId) {
        proofAssetId = await this.assertContractDocumentAsset(requestedProofAssetId, contractId, actor, tx);
      } else if (dto.status === 'done' && fulfillment.proofAssetId) {
        await this.assertExistingContractDocumentAsset(fulfillment.proofAssetId, tx);
      }
      const data = {
        ...(dto.status && ['pending', 'done', 'exception'].includes(dto.status) && { status: dto.status }),
        ...(dto.status === 'done' && { doneDate: dto.doneDate ? new Date(dto.doneDate) : new Date() }),
        ...(reopening && { doneDate: null }),
        ...(dto.amount !== undefined && { amount: dto.amount }),
        ...(proofAssetId && { proofAssetId }),
        ...(dto.note !== undefined && { note: dto.note }),
        ...(dto.title !== undefined && { title: dto.title.trim() }),
        ...(dueDate !== undefined && { dueDate }),
        ...(dto.type !== undefined && { type: dto.type }),
      };
      const claimed = await tx.contractFulfillment.updateMany({
        where: {
          id: fulfillmentId,
          contractId,
          // 重开恰恰要改已完成行；其余写操作照旧不许碰已完成行
          status: reopening ? 'done' : { not: 'done' },
          updatedAt: fulfillment.updatedAt,
          contract: { ...scopedWhere, status: { in: ['signed', 'performing'] } },
        },
        data,
      });
      if (claimed.count !== 1) {
        const current = await tx.contractFulfillment.findFirst({
          where: { id: fulfillmentId, contractId, contract: scopedWhere },
          include: { contract: { select: FULFILLMENT_CONTRACT_SELECT } },
        });
        if (!current) throw new NotFoundException({ error: '履行节点不存在', code: 'NOT_FOUND' });
        this.assertContractCanPerform(current.contract.status, current.contract.signedAssetId);
        if (current.status === 'done' && !reopening) {
          throw new ConflictException({ error: FULFILLMENT_LOCKED_MESSAGE, code: 'FULFILLMENT_LOCKED' });
        }
        throw new ConflictException({
          error: '履约节点版本已变更，请刷新后重试',
          code: 'FULFILLMENT_VERSION_CHANGED',
        });
      }

      await tx.auditLog.create({
        data: {
          userId: actor.userId,
          action: 'CONTRACT_FULFILLMENT_UPDATED',
          resourceType: 'ContractFulfillment',
          resourceId: fulfillmentId,
          details: {
            username: actor.username ?? null,
            contractId,
            fromStatus: fulfillment.status,
            toStatus: dto.status ?? fulfillment.status,
            proofAssetId: proofAssetId ?? fulfillment.proofAssetId ?? null,
            // 免凭证完成留痕：读审计的人看得出这条「已完成」为什么没有凭证
            ...(proofExempt && { proofExempt: true }),
          },
        },
      });
      const updated = await tx.contractFulfillment.findUnique({ where: { id: fulfillmentId } });
      if (!updated) throw new NotFoundException({ error: '履行节点不存在', code: 'NOT_FOUND' });
      return updated;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

    // 节点确认完成 → 消解该合同的到期提醒待办；重开不重发提醒（调度下一档自会再催）
    if (dto.status === 'done') {
      this.resolvePerformanceDue(fulfillment.contract.projectManagementItemId);
    }
    return updated;
  }

  /**
   * 删除履约节点（合同履约 2026-12-25）：节点拆分有误、合同里并没有这一条义务时的处置口径——只有待履约／异常
   * 节点可删；已完成节点是履行事实，锁定（同 updateFulfillment 的 FULFILLMENT_LOCKED）。删后按合同维度消解到期
   * 提醒待办（与确认完成同路径）。节点上已挂的履约证明文件不删：文件记录仍归上传人，可被别的节点复用。
   */
  async deleteFulfillment(contractId: string, fulfillmentId: string, actor: ContractActor) {
    const scopedWhere = this.companyWhere(actor);
    const fulfillment = await this.prisma.contractFulfillment.findFirst({
      where: { id: fulfillmentId, contractId, contract: scopedWhere },
      include: { contract: { select: FULFILLMENT_CONTRACT_SELECT } },
    });
    if (!fulfillment) throw new NotFoundException({ error: '履行节点不存在', code: 'NOT_FOUND' });
    this.assertContractCanPerform(fulfillment.contract.status, fulfillment.contract.signedAssetId);
    if (fulfillment.status === 'done') {
      throw new ConflictException({ error: FULFILLMENT_LOCKED_MESSAGE, code: 'FULFILLMENT_LOCKED' });
    }

    await this.prisma.$transaction(async (tx) => {
      // 状态条件写进 where：读后被人确认完成的节点删不掉（count=0 → 下方按现状报锁定／版本变更）
      const claimed = await tx.contractFulfillment.deleteMany({
        where: {
          id: fulfillmentId,
          contractId,
          status: { in: [...DELETABLE_FULFILLMENT_STATUSES] },
          updatedAt: fulfillment.updatedAt,
          contract: { ...scopedWhere, status: { in: ['signed', 'performing'] } },
        },
      });
      if (claimed.count !== 1) {
        const current = await tx.contractFulfillment.findFirst({
          where: { id: fulfillmentId, contractId, contract: scopedWhere },
          include: { contract: { select: FULFILLMENT_CONTRACT_SELECT } },
        });
        if (!current) throw new NotFoundException({ error: '履行节点不存在', code: 'NOT_FOUND' });
        this.assertContractCanPerform(current.contract.status, current.contract.signedAssetId);
        if (current.status === 'done') {
          throw new ConflictException({ error: FULFILLMENT_LOCKED_MESSAGE, code: 'FULFILLMENT_LOCKED' });
        }
        throw new ConflictException({
          error: '履约节点版本已变更，请刷新后重试',
          code: 'FULFILLMENT_VERSION_CHANGED',
        });
      }

      await tx.auditLog.create({
        data: {
          userId: actor.userId,
          action: 'CONTRACT_FULFILLMENT_DELETED',
          resourceType: 'ContractFulfillment',
          resourceId: fulfillmentId,
          details: {
            username: actor.username ?? null,
            contractId,
            type: fulfillment.type,
            title: fulfillment.title,
            fromStatus: fulfillment.status,
            dueDate: fulfillment.dueDate ?? null,
            proofAssetId: fulfillment.proofAssetId ?? null,
          },
        },
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

    this.resolvePerformanceDue(fulfillment.contract.projectManagementItemId);
    return { id: fulfillmentId, deleted: true };
  }

  /**
   * 重开前置：已完成节点的重开只能在项目管理项「合同」步骤尚未完成时做——步骤一旦标记完成（经履约完成闸放行），
   * 节点结果就是完成依据，不能回头改。指针在合同步骤上即进行中；指针在别处时看该步骤行的状态（重开更早步骤会把
   * 合同步骤重置为待解锁，那时也应当能改）。没挂项目管理项的合同没有步骤可守，放行。
   */
  private async assertContractStepOpen(projectManagementItemId: string | null | undefined): Promise<void> {
    if (!projectManagementItemId) return;
    const item = await this.prisma.projectManagementItem.findUnique({
      where: { id: projectManagementItemId },
      select: { currentStage: true, currentRound: true },
    });
    if (!item || item.currentStage === 'CONTRACT') return;
    const step = await this.prisma.projectManagementStage.findFirst({
      where: { projectManagementItemId, stageKey: 'CONTRACT', round: item.currentRound ?? 1 },
      select: { status: true },
    });
    if (step?.status === 'COMPLETED') {
      throw new ConflictException({
        error: '合同步骤已完成，履约节点不可重新打开；如需调整请先将合同步骤重新设置为进行中',
        code: 'FULFILLMENT_REOPEN_LOCKED',
      });
    }
  }

  /** 合同是否经「合同履约」按合同正本拆分生成过节点：看来源留痕键是否存在（硬闸——数据库出错原样上抛，不当「没有」放行） */
  private async hasPerformanceSource(contractId: string): Promise<boolean> {
    const row = await this.prisma.systemConfig.findUnique({
      where: { key: this.performanceSourceKey(contractId) },
      select: { key: true },
    });
    return row != null;
  }

  /**
   * 按合同维度消解到期提醒待办（通知类型 CONTRACT_PERFORMANCE_DUE 由提醒调度产生，深链 /projects?projectId=<PMI>；
   * 任一节点确认完成／删除即清该合同全部提醒——spec「按该合同维度消解」）。没挂项目管理项的合同无从定位项目，不消解。
   * best-effort：消解失败不影响已完成动作。
   */
  private resolvePerformanceDue(projectManagementItemId: string | null | undefined): void {
    if (!projectManagementItemId) return;
    void this.notifications
      ?.resolveActionable('CONTRACT_PERFORMANCE_DUE', '/projects?projectId=' + projectManagementItemId)
      .catch(() => {});
  }

  /** 签署合同转履行中（首次登记履行节点时自动） */
  async startPerforming(id: string, companyFilter: CompanyFilter) {
    const scopedWhere = this.companyWhere(companyFilter);
    const contract = await this.get(id, scopedWhere);
    this.assertContractCanPerform(contract.status, contract.signedAssetId);
    if (contract.status === 'performing') return contract;

    const claimed = await this.prisma.contract.updateMany({
      where: { id, ...scopedWhere, status: 'signed', updatedAt: contract.updatedAt },
      data: { status: 'performing' },
    });
    if (claimed.count !== 1) {
      const current = await this.prisma.contract.findFirst({
        where: { id, ...scopedWhere },
        select: { status: true, signedAssetId: true },
      });
      if (!current) throw new NotFoundException({ error: '合同不存在', code: 'NOT_FOUND' });
      this.assertContractCanPerform(current.status, current.signedAssetId);
      throw new ConflictException({ error: '合同版本已变更，请刷新后重试', code: 'CONTRACT_VERSION_CHANGED' });
    }
    const updated = await this.prisma.contract.findFirst({ where: { id, ...scopedWhere } });
    if (!updated) throw new NotFoundException({ error: '合同不存在', code: 'NOT_FOUND' });
    return updated;
  }

  /**
   * 验收办结（7.6.2）：验收节点完成 → accepted + 履行结果公告（7.6.2.2）。
   * dto.evaluate=true 时同步生成履约评价骨架（evaluationSource=contract，等级由 :3005 供应商评价表填写）。
   */
  async accept(
    id: string,
    dto: { note?: string; proofAssetId?: string; publishNotice?: boolean },
    actor: ContractActor,
  ) {
    const scopedWhere = this.companyWhere(actor);
    const contract = await this.get(id, scopedWhere);
    this.assertContractNotClosed(contract.status);
    if (!['signed', 'performing'].includes(contract.status)) {
      throw new BadRequestException({ error: '合同签署/履行中才可验收办结', code: 'BAD_STATUS' });
    }
    this.assertSignedEvidence(contract.signedAssetId);
    const existing = contract.fulfillments.find(
      (fulfillment: any) => fulfillment.type === 'acceptance'
        && fulfillment.status === 'done'
        && Boolean(fulfillment.proofAssetId),
    );
    const requestedProofAssetId = dto.proofAssetId?.trim() || undefined;
    if (existing && requestedProofAssetId && requestedProofAssetId !== existing.proofAssetId) {
      throw new ConflictException({
        error: '验收节点已完成，验收凭证不可覆盖',
        code: 'FULFILLMENT_LOCKED',
      });
    }
    if (!requestedProofAssetId && !existing) {
      throw new BadRequestException({
        error: '验收办结前必须上传验收证明，或先完成带证明的验收节点',
        code: 'ACCEPTANCE_PROOF_REQUIRED',
      });
    }

    return this.prisma.$transaction(async (tx) => {
      if (existing?.proofAssetId) {
        await this.assertExistingContractDocumentAsset(existing.proofAssetId, tx);
      }
      const suppliedProofAssetId = requestedProofAssetId && !existing
        ? await this.assertContractDocumentAsset(requestedProofAssetId, id, actor, tx)
        : undefined;
      const claimed = await tx.contract.updateMany({
        where: {
          id,
          ...scopedWhere,
          status: { in: ['signed', 'performing'] },
          updatedAt: contract.updatedAt,
        },
        data: { status: 'accepted' },
      });
      if (claimed.count !== 1) {
        const current = await tx.contract.findFirst({
          where: { id, ...scopedWhere },
          select: { status: true },
        });
        if (!current) throw new NotFoundException({ error: '合同不存在', code: 'NOT_FOUND' });
        this.assertContractNotClosed(current.status);
        throw new ConflictException({ error: '合同版本已变更，请刷新后重试', code: 'CONTRACT_VERSION_CHANGED' });
      }

      let acceptance = existing;
      if (!acceptance && suppliedProofAssetId) {
        const pendingAcceptance = contract.fulfillments.find(
          (fulfillment: any) => fulfillment.type === 'acceptance' && fulfillment.status !== 'done',
        );
        if (pendingAcceptance) {
          const acceptanceClaim = await tx.contractFulfillment.updateMany({
            where: {
              id: pendingAcceptance.id,
              contractId: id,
              contract: scopedWhere,
              status: { not: 'done' },
              updatedAt: pendingAcceptance.updatedAt,
            },
            data: {
              status: 'done',
              doneDate: new Date(),
              proofAssetId: suppliedProofAssetId,
              note: dto.note?.trim() || pendingAcceptance.note || null,
            },
          });
          if (acceptanceClaim.count !== 1) {
            throw new ConflictException({
              error: '验收节点版本已变更，请刷新后重试',
              code: 'FULFILLMENT_VERSION_CHANGED',
            });
          }
          acceptance = await tx.contractFulfillment.findUnique({ where: { id: pendingAcceptance.id } });
        } else {
          acceptance = await tx.contractFulfillment.create({
            data: {
              contractId: id,
              type: 'acceptance',
              title: '合同验收',
              status: 'done',
              doneDate: new Date(),
              proofAssetId: suppliedProofAssetId,
              note: dto.note?.trim() || null,
            },
          });
        }
      }
      if (!acceptance?.proofAssetId) {
        throw new BadRequestException({
          error: '验收办结前必须具备可核验的验收证明',
          code: 'ACCEPTANCE_PROOF_REQUIRED',
        });
      }

      await tx.auditLog.create({
        data: {
          userId: actor.userId,
          action: 'CONTRACT_ACCEPTED',
          resourceType: 'Contract',
          resourceId: id,
          details: {
            username: actor.username ?? null,
            fromStatus: contract.status,
            toStatus: 'accepted',
            acceptanceFulfillmentId: acceptance.id,
            proofAssetId: acceptance.proofAssetId,
          },
        },
      });

      // 履行结果公告生成已下线（2026-10-23 用户裁定：公告中心不再发布合同/履行结果公告，
      // 项目流程亦不自动生成发表）——announcementId 恒 null 保持返回结构兼容
      const announcementId: string | null = null;

      const updated = await tx.contract.findUnique({ where: { id } });
      if (!updated) throw new NotFoundException({ error: '合同不存在', code: 'NOT_FOUND' });
      return { contract: updated, announcementId };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  /** 终止（协商解除/违约终止），理由必填 */
  async terminate(id: string, reason: string, actor: ContractActor) {
    if (!reason?.trim()) throw new BadRequestException({ error: '请填写终止理由', code: 'REASON_REQUIRED' });
    const scopedWhere = this.companyWhere(actor);
    const contract = await this.get(id, scopedWhere);
    this.assertContractNotClosed(contract.status);

    return this.prisma.$transaction(async (tx) => {
      const claimed = await tx.contract.updateMany({
        where: {
          id,
          ...scopedWhere,
          status: { notIn: ['accepted', 'terminated'] },
          updatedAt: contract.updatedAt,
        },
        data: { status: 'terminated', reviewNote: reason.trim() },
      });
      if (claimed.count !== 1) {
        const current = await tx.contract.findFirst({
          where: { id, ...scopedWhere },
          select: { status: true },
        });
        if (!current) throw new NotFoundException({ error: '合同不存在', code: 'NOT_FOUND' });
        this.assertContractNotClosed(current.status);
        throw new ConflictException({ error: '合同版本已变更，请刷新后重试', code: 'CONTRACT_VERSION_CHANGED' });
      }
      await tx.auditLog.create({
        data: {
          userId: actor.userId,
          action: 'CONTRACT_TERMINATED',
          resourceType: 'Contract',
          resourceId: id,
          details: {
            username: actor.username ?? null,
            fromStatus: contract.status,
            toStatus: 'terminated',
            reason: reason.trim(),
          },
        },
      });
      const updated = await tx.contract.findUnique({ where: { id } });
      if (!updated) throw new NotFoundException({ error: '合同不存在', code: 'NOT_FOUND' });
      return updated;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  // ─────────────────────────── 工具 ───────────────────────────

  /** 合同编号：HT-YYYYMM-序号（按月递增） */
  private async nextContractCode() {
    const ym = new Date().toISOString().slice(0, 7).replace('-', '');
    const prefix = `HT-${ym}-`;
    const latest = await this.prisma.contract.findFirst({
      where: { contractCode: { startsWith: prefix } },
      orderBy: { contractCode: 'desc' },
      select: { contractCode: true },
    });
    const next = latest ? Number(latest.contractCode.slice(prefix.length)) + 1 : 1;
    return `${prefix}${String(next).padStart(4, '0')}`;
  }
}
