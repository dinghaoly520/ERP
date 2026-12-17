/* =================================================================
   CaUnbindService — 取消 CA 证书绑定（2026-12-16）
   供应商本人验过登录密码（一次性凭据证明，动作 revoke）之后，撤掉自己生效中的 CA 绑定。
   U 盾不在手边也能办——密码验证，不用 U 盾签名。
   设计：docs/superpowers/specs/2026-12-16-ca-unbind-design.md §5.1–5.3
   ================================================================= */
import {
  Injectable, BadRequestException, ConflictException, ForbiddenException, NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CaChallengeService } from './ca-challenge.service';
import { CaEligibilityService } from './ca-eligibility.service';

export interface CaRevokeInput {
  /** 登录人（令牌里的账号） */
  userId: string;
  /** 路径上的绑定编号——用户在页面上看到的那一条 */
  bindingId: string;
  /** 密码重证签发的一次性凭据证明 */
  credentialProofId: string;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface CaRevokeResult {
  cert: { id: string; credentialScheme: 'scca-pkcs7'; bindingStatus: 'REVOKED' };
  caCredentialRevision: number;
}

/** 撤销原因落列的取值：供应商本人在「证书与U盾」页取消绑定 */
export const SELF_UNBIND_REASON = 'self-unbind';

@Injectable()
export class CaUnbindService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly challengeService: CaChallengeService,
    private readonly eligibilityService: CaEligibilityService,
  ) {}

  async revoke(input: CaRevokeInput): Promise<CaRevokeResult> {
    const supplier = await this.prisma.supplier.findUnique({ where: { userId: input.userId }, select: { id: true } });
    if (!supplier) throw new ForbiddenException({ error: '供应商不存在', code: 'SUPPLIER_NOT_FOUND' });

    const binding = await this.prisma.supplierCert.findUnique({
      where: { id: input.bindingId },
      include: {
        signingCaCertificate: { select: { serialHex: true } },
        encryptionCaCertificate: { select: { serialHex: true } },
      },
    });
    if (!binding) throw new NotFoundException({ error: '绑定记录不存在', code: 'CERT_NOT_FOUND' });
    if (binding.supplierId !== supplier.id) throw new ForbiddenException({ error: '无权操作此证书', code: 'FORBIDDEN' });
    if (binding.credentialScheme !== 'scca-pkcs7') {
      throw new BadRequestException({ error: '该绑定不是 CA 证书绑定', code: 'NOT_CA_BINDING' });
    }
    if (binding.bindingStatus !== 'ACTIVE') {
      throw new ConflictException({ error: '绑定状态已变化，请刷新后重试', code: 'CA_BINDING_CHANGED' });
    }

    // 门禁先于凭据：凭据是一次性的，被在途业务拦下就作废的话，办完在途业务还得重新验密码
    await this.eligibilityService.assertNoPendingCredentialWork(supplier.id, '取消绑定');

    const proofOk = await this.challengeService.consumeProof(input.credentialProofId, input.userId, 'revoke');
    if (!proofOk) throw new ForbiddenException({ error: '密码验证已失效，请重新验证', code: 'REAUTH_REQUIRED' });

    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      // 只改「这一条、且仍是生效中」的绑定。改不到＝门禁通过之后有人换绑过——撤不掉别的绑定
      const revoked = await tx.supplierCert.updateMany({
        where: { id: binding.id, supplierId: supplier.id, bindingStatus: 'ACTIVE', credentialScheme: 'scca-pkcs7' },
        data: { bindingStatus: 'REVOKED', revokedAt: now, revocationReason: SELF_UNBIND_REASON },
      });
      if (revoked.count !== 1) {
        throw new ConflictException({ error: '绑定状态已变化，请刷新后重试', code: 'CA_BINDING_CHANGED' });
      }

      // 这张签名证书在本供应商名下的占用登记：释放，主体归属保留（重新绑定同一张证书时再回到占用中）
      if (binding.signingCaCertificateId) {
        await tx.caSigningCertificateClaim.updateMany({
          where: { certificateId: binding.signingCaCertificateId, supplierId: supplier.id },
          data: { status: 'RELEASED', releaseAt: now },
        });
      }

      const updated = await tx.supplier.update({
        where: { id: supplier.id },
        select: { caCredentialRevision: true },
        data: { caCredentialRevision: { increment: 1 } },
      });

      await tx.auditLog.create({
        data: {
          userId: input.userId,
          action: 'CA_UNBIND',
          resourceType: 'supplier_cert',
          resourceId: binding.id,
          details: {
            supplierId: supplier.id,
            // 序列号记小写——与绑定那一行审计（CA_BIND）同一个写法，按序列号查「谁绑过、谁解绑过」两行对得上
            signCertSerialHex: binding.signingCaCertificate?.serialHex?.toLowerCase() ?? null,
            encCertSerialHex: binding.encryptionCaCertificate?.serialHex?.toLowerCase() ?? null,
          },
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null,
        },
      });

      return {
        cert: { id: binding.id, credentialScheme: 'scca-pkcs7' as const, bindingStatus: 'REVOKED' as const },
        caCredentialRevision: updated.caCredentialRevision,
      };
    });
  }
}
