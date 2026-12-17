/* =================================================================
   CaEligibilityService — 绑定资格门禁（阶段1 Task8）
   前置功能闸（CA_BINDING_ENABLED + 试点白名单）+ 业务资格 + 在途门禁
   ================================================================= */
import { Injectable, ConflictException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { loadCaConfig } from './ca.module';

export interface EligibilityResult {
  eligible: boolean;
  reason?: string;
  code?: string;
  affectedItems?: Array<{ projectId: string; submissionId?: string; action: string; reason: string }>;
}

/** 在途提示句尾怎么说这件事：绑定/换绑＝切换证书，取消绑定＝取消绑定 */
export type CredentialWorkVerb = '切换证书' | '取消绑定';

@Injectable()
export class CaEligibilityService {
  constructor(private readonly prisma: PrismaService) {}

  /** 绑定/换绑：功能闸 + 账号资格 + 在途门禁 */
  async assertBindEligible(supplierId: string, userId: string): Promise<void> {
    // ── 功能闸 ──
    const cfg = loadCaConfig();
    if (!cfg.CA_BINDING_ENABLED) {
      throw new ForbiddenException({ error: 'CA 绑定功能未开放', code: 'CA_BINDING_DISABLED' });
    }
    if (cfg.CA_PILOT_SUBJECT_IDS.length > 0 && !cfg.CA_PILOT_SUBJECT_IDS.includes(supplierId)) {
      throw new ForbiddenException({ error: '试点阶段仅白名单供应商可用', code: 'CA_PILOT_ONLY' });
    }

    // ── 业务资格 ──
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
      include: { user: { select: { isActive: true, isFrozen: true } } },
    });
    if (!supplier) throw new ForbiddenException({ error: '供应商不存在', code: 'SUPPLIER_NOT_FOUND' });
    if (!supplier.user?.isActive) throw new ForbiddenException({ error: '账号未激活', code: 'ACCOUNT_PENDING' });
    if (supplier.user?.isFrozen) throw new ForbiddenException({ error: '账号已被冻结', code: 'ACCOUNT_FROZEN' });
    if (supplier.status !== 'APPROVED') throw new ForbiddenException({ error: '供应商未审核通过', code: 'ACCOUNT_PENDING' });
    if (supplier.isTemporary && supplier.temporaryExpiresAt && supplier.temporaryExpiresAt < new Date()) {
      throw new ForbiddenException({ error: '临时供应商有效期已过', code: 'TEMPORARY_EXPIRED' });
    }

    await this.assertNoPendingCredentialWork(supplierId, '切换证书');
  }

  /**
   * 在途门禁——绑定、换绑、取消绑定共用。两边必须是同一把尺：只拦一头，「先取消绑定、再绑别的证书」
   * 就把另一头绕过去了。
   *
   * 在途业务＝还需要用现在这把 U 盾去签的事，且只算还办得了的：流标（ABORTED）、归档（ARCHIVED）之后
   * 再也签不了的回执与确认不算；开标确认只在开标阶段办得了，评标（EVALUATING）一启动就不算——
   * 不然投过标又赶上项目流标（或还没确认就被启动评标）的供应商永远换绑、解绑不了。
   * 取消绑定不看功能开关与试点名单：已经绑上的证书，开关关了也要取得消。
   *
   * 原生 SQL（Json 字段与枚举列不走 typed where）；每类最多取 20 条，提示里的数到 20 为止，照样拦。
   */
  async assertNoPendingCredentialWork(supplierId: string, verb: CredentialWorkVerb): Promise<void> {
    // ① 已投递、尚未开标。开标时的解密、回执、确认都按「当前生效的绑定」验签，标书却是用绑定当时的证书
    //    加密的——开标前换绑或取消绑定，这份标书到开标时就解不开。投递回执投完就能签，所以②拦不住这种情形。
    //    项目行读不到（LEFT JOIN 没连上）也算未开标：宁可多拦，不漏。
    const unopened = await this.prisma.$queryRaw<Array<{ id: string; projectId: string }>>`
      SELECT s."id", s."projectId" FROM "SupplierBidSubmission" s
      LEFT JOIN "BidProject" p ON p."id" = s."projectId"
      WHERE s."supplierId" = ${supplierId} AND s."status" = 'submitted'
        AND (p."id" IS NULL OR p."stage" NOT IN ('EVALUATING', 'ARCHIVED', 'ABORTED'))
      LIMIT 20`;
    if (unopened.length > 0) {
      throw new ConflictException({
        error: `已投递且尚未开标的标书 ${unopened.length} 份，须等开标结束后再${verb}`,
        code: 'CERT_DEPENDENCIES_PENDING',
        affectedItems: unopened.map((s) => ({
          projectId: s.projectId, submissionId: s.id, action: 'unopened-bid', reason: '标书已投递、尚未开标',
        })),
      } as any);
    }

    const affectedItems: EligibilityResult['affectedItems'] = [];
    // ② 回执未签。回执没有阶段门——评标期也签得了，所以只排除流标与归档
    const pendingReceipts = await this.prisma.$queryRaw<Array<{ id: string; projectId: string }>>`
      SELECT s."id", s."projectId" FROM "SupplierBidSubmission" s
      LEFT JOIN "BidProject" p ON p."id" = s."projectId"
      WHERE s."supplierId" = ${supplierId} AND s."status" = 'submitted'
        AND s."receiptSignature" IS NULL
        AND (p."id" IS NULL OR p."stage" NOT IN ('ABORTED', 'ARCHIVED'))
      LIMIT 20`;
    for (const r of pendingReceipts) {
      affectedItems.push({ projectId: r.projectId, submissionId: r.id, action: 'receipt', reason: '回执未签署' });
    }
    // ③ 开标确认未闭环（经 BidSupplier 关联到供应商）。开标确认只在开标阶段办得了（评标一启动，大厅就回
    //    「项目不在开标阶段」），而启动评标并不要求全部确认——所以阶段条件与①同一张表：评标阶段不再算在途，
    //    不然没确认的供应商整个评标期都换绑、取消绑定不了，提示却是「须先完成」
    const pendingConfirms = await this.prisma.$queryRaw<Array<{ id: string; projectId: string }>>`
      SELECT b."projectId", b."bidSupplierId" as id FROM "BidOpeningRecord" b
      JOIN "BidSupplier" bs ON bs.id = b."bidSupplierId"
      LEFT JOIN "BidProject" p ON p."id" = b."projectId"
      WHERE bs."supplierId" = ${supplierId} AND b."confirmSignature" IS NULL
        AND (p."id" IS NULL OR p."stage" NOT IN ('EVALUATING', 'ARCHIVED', 'ABORTED'))
      LIMIT 20`;
    for (const r of pendingConfirms) {
      affectedItems.push({ projectId: r.projectId, submissionId: r.id, action: 'opening-confirm', reason: '开标确认未完成' });
    }

    if (affectedItems.length > 0) {
      throw new ConflictException({
        error: `存在在途业务（${affectedItems.length} 项待办），须先完成后再${verb}`,
        code: 'CERT_DEPENDENCIES_PENDING',
        affectedItems, // I6 修复：附到响应体（filter details 白名单已扩）
      } as any);
    }
  }
}
