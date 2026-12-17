/* =================================================================
   ca-binding.controller — CA 双证绑定/能力投影/操作查询（阶段1 Task8）
   ================================================================= */
import { Controller, Post, Get, Body, Param, Req, HttpCode, HttpStatus, ConflictException, ForbiddenException, BadRequestException, Logger } from '@nestjs/common';
import { Roles } from '../common/decorators/roles.decorator';
import { AnyRole } from '../common/decorators/any-role.decorator';
import { Throttle } from '@nestjs/throttler';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { createHash } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { CaChallengeService } from './ca-challenge.service';
import { CaVerificationService, normalizeToDer } from './ca-verification.service';
import { verificationFailedMessage, verificationFailureText } from './verification-failure-copy';
import { CaEvidenceService } from './ca-evidence.service';
import { CaOperationService } from './ca-operation.service';
import { CaEligibilityService } from './ca-eligibility.service';
import { getClientIp } from '../common/client-ip.util';
import { parseCertificate } from '../common/crypto/x509/x509-cert';
import { loadCaConfig } from './ca.module';
import { IsString, MinLength, MaxLength, IsOptional, IsIn } from 'class-validator';

/** 绑定行被新的绑定替换（换绑，或旧方式绑定换成 CA 绑定）时的作废原因。本人取消绑定记的是 self-unbind */
export const REPLACED_BINDING_REASON = 'replaced';

export class CaBindChallengeDto {
  @IsString() @MinLength(10) @MaxLength(128) credentialProofId!: string;
  @IsString() @MinLength(50) @MaxLength(90000) signCertPem!: string;
  @IsString() @MinLength(50) @MaxLength(90000) encCertPem!: string;
}

export class CaBindDto {
  @IsString() @IsIn(['scca-pkcs7']) credentialScheme!: string;
  @IsString() @MinLength(10) @MaxLength(128) challengeId!: string;
  @IsString() @MinLength(32) @MaxLength(262144) signP7!: string;
  @IsString() @MinLength(10) @MaxLength(128) credentialProofId!: string;
  @IsString() @MinLength(50) @MaxLength(90000) signCertPem!: string;
  @IsString() @MinLength(50) @MaxLength(90000) encCertPem!: string;
  @IsOptional() @IsString() @MaxLength(64) expectedActiveBindingId?: string | null;
}

/** 平台接收的投递方式（兼容字段 allowedEnvelopeVersions 的取值，与账号有没有绑定无关）。
 *  2026-12-02 之前的提交页拿这个字段当第一道闸——里面没有新版就说「新版加密投递通道尚未开放」，有才往下看绑定。
 *  所以这里必须恒列新版：取值跟着绑定走（没绑回空）的话，接口先于门户上线时，没绑证书的供应商在旧页面上照旧被误报。
 *  「这个账号现在能不能投」看 activeBinding；投递链从不看这个字段。
 *  2026-12-04（本地票 136m）：服务端投递入口已关闭 dual-v2，此处同步只留新版 dual-v3。 */
const PLATFORM_ENVELOPE_VERSIONS = ['dual-v3'];

@ApiTags('CA 绑定')
@Controller('ca')
export class CaBindingController {
  private readonly logger = new Logger(CaBindingController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly challengeService: CaChallengeService,
    private readonly verificationService: CaVerificationService,
    private readonly evidenceService: CaEvidenceService,
    private readonly operationService: CaOperationService,
    private readonly eligibilityService: CaEligibilityService,
  ) {}

  @Get('capabilities')
  @AnyRole()
  @ApiOperation({ summary: '当前主体 CA 能力投影' })
  async getCapabilities(@Req() req: Request) {
    const userId = (req as any).user?.sub;
    if (!userId) return { provider: 'none', activeBinding: null, allowedActions: [], allowedEnvelopeVersions: PLATFORM_ENVELOPE_VERSIONS };
    const supplier = await this.prisma.supplier.findUnique({ where: { userId } });
    if (!supplier) return { provider: 'none', activeBinding: null, allowedActions: [], allowedEnvelopeVersions: PLATFORM_ENVELOPE_VERSIONS };

    const activeBinding = await this.prisma.supplierCert.findFirst({
      where: { supplierId: supplier.id, bindingStatus: 'ACTIVE' },
      include: {
        signingCaCertificate: { select: { serialHex: true, subjectDisplay: true, notAfter: true, sha256Fingerprint: true } },
        encryptionCaCertificate: { select: { serialHex: true, subjectDisplay: true, notAfter: true } },
      },
    });
    const isCa = activeBinding?.credentialScheme === 'scca-pkcs7';
    return {
      provider: isCa ? 'scca' : 'none',
      credentialScheme: activeBinding?.credentialScheme ?? 'legacy-raw-sm2',
      caCredentialRevision: supplier.caCredentialRevision,
      activeBinding: activeBinding ? {
        id: activeBinding.id,
        kind: isCa ? 'ca' : 'legacy',
        signingCert: activeBinding.signingCaCertificate
          ? { serialHex: activeBinding.signingCaCertificate.serialHex, subject: activeBinding.signingCaCertificate.subjectDisplay, notAfter: activeBinding.signingCaCertificate.notAfter, sha256Fingerprint: activeBinding.signingCaCertificate.sha256Fingerprint }
          : null,
        encryptionCert: activeBinding.encryptionCaCertificate
          ? { serialHex: activeBinding.encryptionCaCertificate.serialHex, subject: activeBinding.encryptionCaCertificate.subjectDisplay, notAfter: activeBinding.encryptionCaCertificate.notAfter }
          : null,
      } : null,
      allowedActions: isCa ? ['self-test', 'sign'] : [],
      allowedEnvelopeVersions: PLATFORM_ENVELOPE_VERSIONS,
    };
  }

  @Post('bind-challenge')
  @Roles('supplier')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @ApiOperation({ summary: '绑定挑战（已登录+近期凭据验证后调用）' })
  async createBindChallenge(@Body() dto: CaBindChallengeDto, @Req() req: Request) {
    const userId = (req as any).user?.sub;
    const sid = (req as any).user?.sid;
    const supplier = await this.prisma.supplier.findUnique({ where: { userId } });
    if (!supplier) throw new ForbiddenException({ error: '供应商不存在', code: 'SUPPLIER_NOT_FOUND' });

    await this.eligibilityService.assertBindEligible(supplier.id, userId);

    // C1 修复：原子消费近期密码重证凭据（userId+action 校验）——失败即拒
    const proofOk = await this.challengeService.consumeProof(dto.credentialProofId, userId, 'bind');
    if (!proofOk) {
      throw new ForbiddenException({ error: '密码验证已失效，请重新验证', code: 'REAUTH_REQUIRED' });
    }

    // I11 修复：待绑双证指纹（签名+加密）都入签名上下文——签名承诺覆盖双证集合
    const signDer = normalizeToDer(dto.signCertPem);
    const encDer = normalizeToDer(dto.encCertPem);
    const signSha = createHash('sha256').update(signDer).digest('hex');
    const encSha = createHash('sha256').update(encDer).digest('hex');

    // 身份核对（I10）——2026-12-16 从提交绑定那一步挪到这里：页面选完证书先来发挑战，盾插错了
    // （插的是别的公司的盾）在这一步就说清，不用输完 PIN、签完名才被拒。提交绑定那一步照样核对
    // （挑战发出以后换成别的证书也绑不上），两步共用同一份判定与说法。
    assertSignCertBelongsToSupplier(this.readSignCertForChallenge(signDer), supplier);

    // 当前 CA 绑定——只认 CA 方式的行。旧方式留下的生效中行不算「当前 CA 绑定」：对它来说这是首次绑定，
    // 页面也按未绑定处理（2026-12-16 终审）
    const active = await this.prisma.supplierCert.findFirst({
      where: { supplierId: supplier.id, bindingStatus: 'ACTIVE', credentialScheme: 'scca-pkcs7' },
      include: {
        signingCaCertificate: { select: { sha256Fingerprint: true } },
        encryptionCaCertificate: { select: { sha256Fingerprint: true } },
      },
    });
    // 同一组证书（签名证、加密证都没变）＝没有东西可换：在这里就说明白，不让用户输完 PIN、
    // 签完名到绑定那一步才失败（2026-12-16）。只换了其中一张证书照常放行。
    if (active?.signingCaCertificate?.sha256Fingerprint === signSha
      && active.encryptionCaCertificate?.sha256Fingerprint === encSha) {
      throw new ConflictException({ error: '当前账号绑定的就是这张证书，无需更换', code: 'CA_SAME_CERTIFICATE' });
    }
    const ch = await this.challengeService.createBound({
      userId, sid: sid ?? '', purpose: active ? 'replace' : 'bind',
      signCertSha256: signSha, encCertSha256: encSha,
    });
    return {
      challengeId: ch.challengeId,
      operationId: ch.challengeId, // 简化——阶段2 分离
      toSign: ch.toSign,
      expiresAt: ch.expiresAt.toISOString(),
      purpose: active ? 'replace' : 'bind',
      expectedActiveBindingId: active?.id ?? null,
    };
  }

  @Post('bind')
  @Roles('supplier')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 3, ttl: 300000 } })
  @ApiOperation({ summary: 'CA 双证绑定/换绑' })
  async bind(@Body() dto: CaBindDto, @Req() req: Request) {
    const userId = (req as any).user?.sub;
    const sid = (req as any).user?.sid;
    const supplier = await this.prisma.supplier.findUnique({ where: { userId } });
    if (!supplier) throw new ForbiddenException({ error: '供应商不存在', code: 'SUPPLIER_NOT_FOUND' });

    // 资格+在途门禁
    await this.eligibilityService.assertBindEligible(supplier.id, userId);

    // 解析双证
    const signDer = normalizeToDer(dto.signCertPem);
    const encDer = normalizeToDer(dto.encCertPem);
    const signCert = parseCertificate(signDer);
    const encCert = parseCertificate(encDer);
    const signSha = createHash('sha256').update(signDer).digest('hex');
    const encSha = createHash('sha256').update(encDer).digest('hex');

    // KeyUsage 硬校验（签名证=DigitalSignature；加密证=KeyEncipherment）
    if (!signCert.keyUsage.includes('DigitalSignature')) {
      throw new BadRequestException({ error: '签名证书 KeyUsage 缺 DigitalSignature', code: 'CA_ALG_UNSUPPORTED' });
    }
    if (!encCert.keyUsage.includes('KeyEncipherment')) {
      throw new BadRequestException({ error: '加密证书 KeyUsage 缺 KeyEncipherment', code: 'CA_ALG_UNSUPPORTED' });
    }

    // 身份核对（I10）：与选证书那一步同一份判定——那一步拦不住的直调请求（挑战发出后换了证书）在这里拒
    assertSignCertBelongsToSupplier(signCert, supplier);

    // 消费挑战——purpose 用创建时的实际值（首绑 bind/换绑 replace 同族，硬编码会 MISMATCH）
    const actualPurpose = (await this.challengeService.getPurpose(dto.challengeId)) ?? 'bind';
    const claimed = await this.challengeService.claimAndConsume(
      dto.challengeId, actualPurpose as 'bind' | 'replace', `${userId}:${sid ?? ''}`);
    if (!claimed) throw new ConflictException({ error: '挑战已消费或已过期', code: 'CA_CHALLENGE_USED' });

    // I11 第二半：已签上下文承诺的加密证指纹必须与本次提交一致（双证集合不可替换）
    try {
      const ctx: { encCertSha256?: string } = JSON.parse(claimed.toSign);
      if (ctx.encCertSha256 && ctx.encCertSha256 !== encSha) {
        throw new BadRequestException({ error: '加密证书与签名上下文不符', code: 'CA_CERT_MISMATCH' });
      }
    } catch (e) {
      if (e instanceof BadRequestException) throw e;
      throw new BadRequestException({ error: '绑定上下文异常', code: 'CA_CHALLENGE_INVALID' });
    }

    // 验签
    const verification = await this.verificationService.verifySignature({
      p7B64: dto.signP7, expectedToSign: claimed.toSign, purpose: 'bind',
      expectedSignCert: { serialHex: signCert.serialHex.toLowerCase(), sha256: signSha },
    });
    if (!verification.ok) {
      throw new BadRequestException({ error: verificationFailedMessage('绑定签名', verification.code, 'binding'), code: verification.code });
    }

    // 事务：CaCertificate upsert + Claim + SupplierCert 新行 + 旧 ACTIVE→REVOKED + revision++
    const result = await this.prisma.$transaction(async (tx) => {
      // 双证 upsert
      const signCaCert = await tx.caCertificate.upsert({
        where: { sha256Fingerprint: signSha },
        create: {
          derBase64: signDer.toString('base64'), sha256Fingerprint: signSha,
          serialHex: signCert.serialHex.toLowerCase(),
          issuerNameDerHash: createHash('sha256').update(signCert.issuerDn).digest('hex'),
          issuerDisplay: signCert.issuerDn, subjectDisplay: signCert.subjectDn,
          spkiAlgorithmOid: signCert.spkiAlgOid, curveOid: signCert.curveOid,
          keyUsage: signCert.keyUsage, extendedKeyUsage: signCert.extendedKeyUsage,
          unknownExtensionOids: signCert.unknownExtensionOids,
          notBefore: signCert.notBefore, notAfter: signCert.notAfter,
        },
        update: {},
      });
      const encCaCert = await tx.caCertificate.upsert({
        where: { sha256Fingerprint: encSha },
        create: {
          derBase64: encDer.toString('base64'), sha256Fingerprint: encSha,
          serialHex: encCert.serialHex.toLowerCase(),
          issuerNameDerHash: createHash('sha256').update(encCert.issuerDn).digest('hex'),
          issuerDisplay: encCert.issuerDn, subjectDisplay: encCert.subjectDn,
          spkiAlgorithmOid: encCert.spkiAlgOid, curveOid: encCert.curveOid,
          keyUsage: encCert.keyUsage, extendedKeyUsage: encCert.extendedKeyUsage,
          unknownExtensionOids: encCert.unknownExtensionOids,
          notBefore: encCert.notBefore, notAfter: encCert.notAfter,
        },
        update: {},
      });

      // Claim（全局占用）：一张签名证书只归一个主体。先看它登记在谁名下——已在本主体名下
      // ＝同一张签名证书再次绑定（如只换了加密证书），沿用原登记；登记在别的主体名下才是真冲突。
      // 2026-12-16 修复：此前一律新增登记、撞唯一键就报「已被其他主体占用」——供应商拿自己
      // 已绑定的证书重绑也被误报成别的主体占用。
      const held = await tx.caSigningCertificateClaim.findUnique({
        where: { certificateId: signCaCert.id },
        select: { supplierId: true, status: true },
      });
      if (held && held.supplierId !== supplier.id) {
        throw new ConflictException({ error: '该签名证书已被其他主体占用', code: 'CA_CERT_ALREADY_CLAIMED' });
      }
      if (held && held.status !== 'ACTIVE') {
        // 取消绑定（或换绑走）时释放过的登记：这张签名证书重新绑上来，登记回到占用中
        await tx.caSigningCertificateClaim.update({
          where: { certificateId: signCaCert.id },
          data: { status: 'ACTIVE', releaseAt: null },
        });
      }
      if (!held) {
        try {
          await tx.caSigningCertificateClaim.create({
            data: { certificateId: signCaCert.id, supplierId: supplier.id },
          });
        } catch (e: any) {
          // 查完到写之间被别的主体抢先登记（同一张证书并发绑定）
          if (e?.code === 'P2002') {
            throw new ConflictException({ error: '该签名证书已被其他主体占用', code: 'CA_CERT_ALREADY_CLAIMED' });
          }
          throw e;
        }
      }

      // C2 修复：CAS 复核——当前生效的 CA 绑定必须与客户端预期一致（首绑均 null，换绑传旧 id）。
      // 必须排在撤销旧绑定之前：撤销之后事务里读到的生效中绑定恒为空，换绑（预期＝旧绑定编号）
      // 会被判成「绑定状态已变化」。2026-12-16 修复——此前这两段顺序相反，带旧绑定编号的换绑一律被拒。
      // 只认 CA 方式的行：旧方式留下的生效中行不算「当前 CA 绑定」——页面按未绑定传空编号，这里若读到它，
      // 首次绑定 CA 必被拒，刷新页面也不解决（同日终审）。
      const currentActive = await tx.supplierCert.findFirst({
        where: { supplierId: supplier.id, bindingStatus: 'ACTIVE', credentialScheme: 'scca-pkcs7' },
        select: { id: true },
      });
      if ((currentActive?.id ?? null) !== (dto.expectedActiveBindingId ?? null)) {
        throw new ConflictException({ error: '绑定状态已变化，请刷新后重试', code: 'CA_BINDING_CHANGED' });
      }

      // 这一笔要作废的生效中行：当前 CA 绑定（换绑），或旧方式留下的生效中行（换成 CA 绑定）。
      const previous = await tx.supplierCert.findMany({
        where: { supplierId: supplier.id, bindingStatus: 'ACTIVE' },
        select: { id: true, signingCaCertificateId: true },
      });

      // 旧绑定作废，它那张签名证书的占用登记一并释放（与取消绑定同一口径）——不释放的话，换绑之后
      // 旧证书的登记永远停在「占用中」，和它已作废的绑定对不上。本次仍绑同一张签名证书的不在其中，
      // 它的登记已在上面处理（原样沿用或回到占用中）。
      const releasedCertIds = previous
        .map((p) => p.signingCaCertificateId)
        .filter((id): id is string => !!id && id !== signCaCert.id);
      if (releasedCertIds.length > 0) {
        await tx.caSigningCertificateClaim.updateMany({
          where: { certificateId: { in: releasedCertIds }, supplierId: supplier.id },
          data: { status: 'RELEASED', releaseAt: new Date() },
        });
      }

      // 旧 ACTIVE → REVOKED（记下作废原因）。按「这几条、且仍是生效中」去改，并认改到的行数：
      // 复核通过之后、这一句之前，这条绑定若已被同一账号的另一处换掉，不带条件地「把生效中的全作废」
      // 会把那一处刚绑上的新证悄悄换掉，两边都以为自己成功了。
      if (previous.length > 0) {
        const revoked = await tx.supplierCert.updateMany({
          where: { id: { in: previous.map((p) => p.id) }, bindingStatus: 'ACTIVE' },
          data: { bindingStatus: 'REVOKED', revokedAt: new Date(), revocationReason: REPLACED_BINDING_REASON },
        });
        if (revoked.count !== previous.length) {
          throw new ConflictException({ error: '绑定状态已变化，请刷新后重试', code: 'CA_BINDING_CHANGED' });
        }
      }

      // 新行——I7 修复：certSn 用按行唯一命名空间（legacy 序列号命名空间留给 legacy 行；
      // CA 行经 signingCaCertificateId 定位；合同 E.77 的可空化随阶段 2 读端收窄后落地）
      let binding: { id: string };
      try {
        binding = await tx.supplierCert.create({
          data: {
            supplierId: supplier.id,
            certSn: 'ca-' + require('crypto').randomUUID(),
            certDn: signCert.subjectDn,
            publicKey: signCert.publicKeyHex,
            credentialScheme: 'scca-pkcs7',
            signingCaCertificateId: signCaCert.id,
            encryptionCaCertificateId: encCaCert.id,
            bindingRevision: (supplier.caCredentialRevision) + 1,
            createdBy: userId,
            bindingStatus: 'ACTIVE',
          },
        });
      } catch (e: any) {
        // 「一人一条生效中绑定」由部分唯一索引兜底：同一账号另一处抢先绑上了（两处同时首次绑定）
        if (e?.code === 'P2002') {
          throw new ConflictException({ error: '绑定状态已变化，请刷新后重试', code: 'CA_BINDING_CHANGED' });
        }
        throw e;
      }

      await tx.supplier.update({
        where: { id: supplier.id },
        data: { caCredentialRevision: { increment: 1 } },
      });

      // 留痕（契约第 67 条）：谁、把哪一条绑定换成了哪一条。与绑定同一笔事务——写不进就整笔回滚，
      // 不留没有留痕的绑定变更
      await tx.auditLog.create({
        data: {
          userId, action: 'CA_BIND', resourceType: 'supplier_cert', resourceId: binding.id,
          details: {
            supplierId: supplier.id,
            replacedBindingIds: previous.map((p) => p.id),
            signCertSerialHex: signCert.serialHex.toLowerCase(),
            encCertSerialHex: encCert.serialHex.toLowerCase(),
          },
          ipAddress: getClientIp(req),
          userAgent: (req.headers['user-agent'] as string) ?? null,
        },
      });

      return binding;
    }, { timeout: 15000 });

    // 证据记录——失败不阻断已成功的绑定响应（绑定已落库，证据可补）
    try {
      await this.evidenceService.record({
        requestId: `bind-${Date.now()}`, purpose: actualPurpose,
        p7B64: dto.signP7, toSign: claimed.toSign,
        outcome: verification, actorUserId: userId, subjectId: supplier.id, bindingId: result.id,
      });
    } catch (e) {
      console.error('[CA] 绑定证据记录失败（绑定已成功）:', (e as Error).message);
    }

    return { cert: { id: result.id, credentialScheme: 'scca-pkcs7' }, evidenceId: `evi-${Date.now()}` };
  }

  @Get('operations/:operationId')
  @AnyRole()
  @ApiOperation({ summary: 'CA 操作结果查询（超时恢复）' })
  async getOperation(@Param('operationId') id: string, @Req() req: Request) {
    const userId = (req as any).user?.sub;
    const op = await this.operationService.findById(id);
    if (!op) return { status: 'NOT_FOUND' };
    // 主体归属校验（登录操作 subjectId 可能 null——跳过）。
    // 阶段2.5 T8 修复：投递链 op 的 subjectId=supplier.id（供应商域）——对 supplier
    // 主体按 supplier.findUnique(userId).id 比对（原 User id 直比恒 403）
    const subjectId = op.subjectId;
    if (subjectId && op.subjectType === 'supplier') {
      const supplier = await this.prisma.supplier.findUnique({ where: { userId }, select: { id: true } });
      if (supplier && subjectId !== supplier.id) {
        throw new ForbiddenException({ error: '无权访问', code: 'FORBIDDEN' });
      }
      if (!supplier && subjectId !== userId) {
        throw new ForbiddenException({ error: '无权访问', code: 'FORBIDDEN' });
      }
    } else if (subjectId && subjectId !== userId) {
      throw new ForbiddenException({ error: '无权访问', code: 'FORBIDDEN' });
    }
    return { status: op.status, result: op.result, evidenceId: null };
  }

  /**
   * 绑定挑战里读签名证书。平台只读得了国密 SM2 证书，读不出来的（公钥不是 SM2、内容损坏）在这里就按
   * 「证书的类型平台不支持」拒绝：解析器抛的是普通 Error，原样上抛成了服务器错误，页面只能显示兜底的那句话。
   * 解析器具体报了什么只进日志。
   */
  private readSignCertForChallenge(der: Buffer): { subjectDn: string } {
    try {
      return parseCertificate(der);
    } catch (e) {
      this.logger.warn(`签名证书解析失败：${(e as Error).message}`);
      throw new BadRequestException({ error: verificationFailureText('CA_ALG_UNSUPPORTED'), code: 'CA_ALG_UNSUPPORTED' });
    }
  }
}

// ─── 内部工具 ───
/**
 * 签名证书必须是本企业的（I10，fail-closed）：主体里带 18 位机构识别号，且与账号的统一社会信用代码一致。
 * 个人证书、别的企业的证书不得绑定企业账号。选证书（绑定挑战）与提交绑定两步共用这一份判定与说法。
 */
function assertSignCertBelongsToSupplier(signCert: { subjectDn: string }, supplier: { creditCode: string | null }): void {
  const dnIdNumber = extractDnIdNumber(signCert.subjectDn);
  if (!dnIdNumber || (supplier.creditCode && dnIdNumber !== supplier.creditCode)) {
    throw new BadRequestException({
      error: dnIdNumber
        ? `证书主体识别号（${dnIdNumber}）与账号统一社会信用代码（${supplier.creditCode}）不一致`
        : '证书主体缺少机构识别号（SN/OU=NO.1），无法绑定企业账号',
      code: 'CA_IDENTITY_MISMATCH',
    });
  }
}

function extractDnIdNumber(subjectDn: string): string | null {
  // SN=500999202610091118 或 OU=NO.1:500999202610091118
  const snMatch = /SN=([0-9A-Z]{18})/i.exec(subjectDn);
  if (snMatch) return snMatch[1]!;
  const ouMatch = /OU=NO\.1:([0-9A-Z]{18})/i.exec(subjectDn);
  if (ouMatch) return ouMatch[1]!;
  return null;
}
