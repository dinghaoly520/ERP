/** 双信封解密域（F1d）。legacy 代解密剪除后（2026-10-14 用户裁定）：decryptOuter/decryptOuterOne(V3)/adjudicateDecryptFault/acceptSupplierDanger（+私有解密证明） */
import { Injectable, BadRequestException, ConflictException, ForbiddenException, Optional, Logger } from '@nestjs/common';
import * as crypto from 'crypto';
import { PassThrough } from 'stream';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notification/notification.service';
import { BidGateway } from './bid.gateway';
import { BidService } from './bid.service'; // 值导入：emitDecoratorMetadata 需运行时引用，import type 会退化为 Object 致 DI 失败
import { assertPriceMatchesSealed, assertPeriodMatchesSubmitted } from './opening-record-assert.util';
import { notifySupplierDecryptAttribution } from './decrypt-notify.util';
import { decryptFaultDocumentLabels } from '@water-erp/shared';
import { assertDecryptCheckInQuorum } from './decrypt-quorum.util';
import { encryptBuffer, decryptBuffer, streamToBuffer, verifyIntegrity, classifyDecryptOutcome } from './bid-submission.crypto';
import { wrapKey, unwrapKey, isWrappedKey } from '../common/crypto/envelope-crypto';
import { minioClient, MINIO_BUCKET } from '../upload/minio.client';
import { attachMinioErrorBridge } from '../common/minio-stream-bridge.util';
import { Prisma } from '@prisma/client';
import { AdminKeyService } from '../common/crypto/admin-keystore.service';
import { DualEnvelopeService } from '../common/crypto/dual-envelope.service';
import { sha256Hex } from '@water-erp/ukey';
import { randomUUID } from 'crypto';
import { DUAL_V2_AMOUNT_UNIT } from './opening-amount-unit.util';
import type { DualEnvelope, EnvelopeFileEntry, EnvelopeRole, DualV3Envelope, DualV3FileEntry } from '@water-erp/ukey';

const PASS2_BUFFER_HWM = 1024 * 1024; // 1 MiB 有界背压缓冲

function onceDrainOrClose(stream: PassThrough): Promise<void> {
  if (stream.destroyed) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      stream.off('drain', done);
      stream.off('close', done);
      stream.off('error', done);
      resolve();
    };
    stream.once('drain', done);
    stream.once('close', done);
    stream.once('error', done);
  });
}

/** 双信封 v2 角色 → 提交记录资产引用列（与 supplier-portal decrypt-upload 的 DUAL_ROLE_ASSET_KEY 同构，勿漂移） */
const DUAL_ROLE_ASSET_KEYS = {
  technical: 'technicalFileAssetId',
  business: 'businessFileAssetId',
  coverLetter: 'coverLetterAssetId',
  bond: 'bidBondAssetId',
} as const;

/** decryptOuter 单家明细（单家路径直接返回该明细；批量路径以 details 数组聚合） */
export type DecryptOuterDetail =
  | { supplierId: string; supplierName: string; skipped: true }
  | { supplierId: string; supplierName: string; success: true; roles: EnvelopeRole[]; innerAssets: Record<string, string> }
  | { supplierId: string; supplierName: string; success: false; error?: string; code?: string };

export type DecryptOuterResult =
  | DecryptOuterDetail
  | { total: number; success: number; skipped: number; failed: number; details: DecryptOuterDetail[] };

@Injectable()
export class BidDecryptService {
  constructor(
    private prisma: PrismaService,
    private readonly dualEnvelope: DualEnvelopeService,
    private readonly adminKey: AdminKeyService,
    private notificationService: NotificationService,
    private readonly bidService: BidService,
    @Optional() private readonly gateway?: BidGateway,
  ) {}

  private readonly logger = new Logger(BidDecryptService.name);

  /* ═══ Task 12：主持端解外层（dual-v2）—— 管理方私钥解 K_admin → C_inner 归属链落库 ═══ */

  /**
   * 主持端解外层：逐角色读 C_outer（sealedPath || key）→ decryptOuterFile 剥外层 → C_inner
   * 写 MinIO `bid-inner/<projectId>/<bidSupplierId>/<role>.inner` → FileAsset
   * （category=bid_inner_ciphertext）→ submission.innerAssets 归属链 + outerDecryptedAt。
   * supplierId 缺省 = 批量：预筛（dual-v2 && 未解外层 && 未撤回）逐家串行（一次一家一文件），
   * 逐家独立成败返回明细数组。
   */
  async decryptOuter(projectId: string, supplierId?: string, actorId?: string): Promise<DecryptOuterResult> {
    // ── 门控（同 decryptSupplier：OPENING + 会话存在 + 窗口开 + 未暂停）──
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId } });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (project.stage !== 'OPENING') {
      throw new BadRequestException({ error: '项目不在开标阶段，无法解外层', code: 'PROJECT_NOT_OPENING' });
    }
    const session = await this.prisma.bidOpeningSession.findUnique({ where: { projectId } });
    if (!session) {
      throw new BadRequestException({ error: '开标尚未启动，无法解外层', code: 'OPENING_NOT_STARTED' });
    }
    if (session.pausedAt) {
      throw new BadRequestException({ error: '开标已暂停，解外层操作暂时禁止', code: 'OPENING_PAUSED' });
    }
    const now = new Date();
    if (now < session.decryptWindowStart) {
      throw new BadRequestException({ error: '解密窗口尚未开启', code: 'DECRYPT_WINDOW_NOT_OPEN' });
    }
    if (now > session.decryptWindowEnd) {
      throw new BadRequestException({ error: '解密窗口已关闭', code: 'DECRYPT_WINDOW_CLOSED' });
    }

    if (supplierId) return this.decryptOuterOne(projectId, supplierId, actorId);

    // ── 批量：预筛后逐家串行；单家失败不阻塞其余家 ──
    // 楔感知：outerDecryptedAt 为 null 的正常家，或陈旧楔家（innerAssets 为 null 且 updatedAt
    // 停摆 >60s——抢占后崩溃残留）也进入候选，由 decryptOuterOne 的 60s 接管判定处置；
    // 进行中（<60s）家 updatedAt 新鲜，不落入 OR 第二支，不会被干扰
    const targets = await this.prisma.supplierBidSubmission.findMany({
      where: {
        projectId,
        envelopeVersion: { in: ['dual-v2', 'dual-v3'] },
        OR: [
          { outerDecryptedAt: null },
          { innerAssets: { equals: Prisma.DbNull }, updatedAt: { lt: new Date(Date.now() - 60_000) } },
        ],
      },
      select: { supplierId: true },
    });
    const details: DecryptOuterDetail[] = [];
    for (const target of targets) {
      const bs = await this.prisma.bidSupplier.findFirst({
        where: { projectId, supplierId: target.supplierId, submitStatus: { not: '已撤回' } },
        select: { id: true, supplierName: true },
      });
      if (!bs) continue; // 已撤回/无记录：静默排除，不入明细
      try {
        details.push(await this.decryptOuterOne(projectId, bs.id, actorId));
      } catch (e) {
        const resp = (e as { response?: { error?: string; code?: string } })?.response;
        details.push({
          supplierId: bs.id, supplierName: bs.supplierName, success: false,
          error: resp?.error ?? (e as Error).message, code: resp?.code,
        });
      }
    }
    return {
      total: details.length,
      success: details.filter(d => 'success' in d && d.success === true).length,
      skipped: details.filter(d => 'skipped' in d && d.skipped === true).length,
      failed: details.filter(d => !('success' in d && d.success === true) && !('skipped' in d && d.skipped === true)).length,
      details,
    };
  }

  /** 单家解外层（批量逐家调用的原子单元；项目/会话/窗口门控由 decryptOuter 统一执行） */
  private async decryptOuterOne(projectId: string, bidSupplierId: string, actorId?: string): Promise<DecryptOuterDetail> {
    const bidSupplier = await this.prisma.bidSupplier.findFirst({ where: { projectId, id: bidSupplierId } });
    if (!bidSupplier) throw new BadRequestException({ error: '供应商投标记录不存在', code: 'NOT_FOUND' });
    const { supplierName } = bidSupplier;
    // P3-1（2026-11-20 全链路审查）：单家路径补撤回过滤——批量预筛（:104-108）显式滤「已撤回」，
    // 单家直进不查：主持人可对已撤回投标解外层，落不可删的 C_inner 资产+误导性监督日志（污染证据链）。
    if (bidSupplier.submitStatus === '已撤回') {
      throw new BadRequestException({ error: '该供应商已撤回投标，不参与解外层（与批量路径口径一致）', code: 'SUPPLIER_WITHDRAWN' });
    }
    if (!bidSupplier.supplierId) {
      throw new BadRequestException({ error: '供应商未关联系统账户，无信封提交记录', code: 'NOT_FOUND' });
    }
    const submissionSupplierId: string = bidSupplier.supplierId; // 守卫后收窄为 string，闭包（tx）内同样成立
    const submission = await this.prisma.supplierBidSubmission.findUnique({
      where: { supplierId_projectId: { supplierId: submissionSupplierId, projectId } },
    });
    if (!submission) throw new BadRequestException({ error: '供应商无投标提交记录', code: 'NOT_FOUND' });
    if (submission.envelopeVersion === 'dual-v3') {
      // dual-v3（Task10）：每角色历史 adminCertId + DecryptExecution fence + 版本键对象键
      return this.decryptOuterOneV3(projectId, bidSupplierId, actorId, submission, supplierName);
    }
    if (submission.envelopeVersion !== 'dual-v2') {
      throw new BadRequestException({ error: '该供应商采用单层加密（历史投递方式），无外层可解', code: 'NOT_DUAL_TRACK' });
    }
    if (submission.outerDecryptedAt && submission.innerAssets !== null) {
      // 已完整解过（innerAssets 已落库）：快路径跳过。outerDecryptedAt 有值但 innerAssets 为
      // null 不在此跳过——那是并发进行中或崩溃残留的楔，交给下方 ① 抢占 + 60s 陈旧接管判定
      return { supplierId: bidSupplierId, supplierName, skipped: true };
    }
    // ── A-109a 签到 quorum 闸门：置于快路径 skip 之后（幂等重解不被 quorum 拦）；
    //    批量路径单家抛错由 decryptOuter 逐家 catch 转明细，不阻塞其余家 ──
    await assertDecryptCheckInQuorum(this.prisma, projectId);
    const envelope = (submission.envelope ?? null) as DualEnvelope | null;
    const roles = (Object.entries(envelope?.files ?? {}) as Array<[EnvelopeRole, EnvelopeFileEntry]>)
      .filter(([, entry]) => !!entry);
    if (!envelope || roles.length === 0) {
      throw new BadRequestException({ error: '信封缺失或为空，无法解外层', code: 'ENVELOPE_MISSING' });
    }

    let adminPrivateKey: string;
    try {
      adminPrivateKey = await this.adminKey.readPrivateKey(envelope.adminCertId);
    } catch {
      throw new BadRequestException({ error: '开标解密服务暂不可用（管理方证书私钥未就绪），请联系管理员', code: 'ADMIN_KEY_UNAVAILABLE' });
    }

    // ── ① 原子抢占（同 decryptSupplier phase-① 口径）：并发双击/批量重入只有一笔 count=1，
    //    第二笔返回 skipped——不重复 putObject、不重复建 FileAsset/监督日志 ──
    const claimAt = new Date();
    const claim = await this.prisma.supplierBidSubmission.updateMany({
      where: { supplierId: submissionSupplierId, projectId, outerDecryptedAt: null },
      data: { outerDecryptedAt: claimAt },
    });
    if (claim.count === 0) {
      // ── 陈旧楔接管（同 decryptSupplier 60s 口径）：对手在 ② 解密期间崩溃（kill/OOM）→
      // catch 未执行 → outerDecryptedAt 残留、innerAssets 永久 null，快路径/抢占都跳过、批量
      // 预筛静默剔除，恢复只剩改库（旧方式的开标期补传已于 2026-12-07 退役）。此处判定：innerAssets null 且 updatedAt 停摆超 60s →
      // 条件重占（带旧值上限；@updatedAt 刷新使并发第二笔接管 count=0）──
      const fresh = await this.prisma.supplierBidSubmission.findUnique({
        where: { supplierId_projectId: { supplierId: submissionSupplierId, projectId } },
        select: { innerAssets: true, outerDecryptedAt: true, updatedAt: true },
      });
      if (!fresh || fresh.innerAssets !== null || fresh.outerDecryptedAt === null) {
        return { supplierId: bidSupplierId, supplierName, skipped: true }; // 对手进行中（<60s）或已完整落库
      }
      if (fresh.updatedAt >= new Date(Date.now() - 60_000)) {
        return { supplierId: bidSupplierId, supplierName, skipped: true }; // 抢占新鲜：对手仍在解密
      }
      const takeover = await this.prisma.supplierBidSubmission.updateMany({
        where: {
          supplierId: submissionSupplierId, projectId,
          outerDecryptedAt: fresh.outerDecryptedAt, // 只重占看到的这份陈旧标记，值变了就不动
          updatedAt: { lt: new Date(Date.now() - 60_000) },
        },
        data: { outerDecryptedAt: claimAt },
      });
      if (takeover.count === 0) {
        return { supplierId: bidSupplierId, supplierName, skipped: true }; // 并发另一笔先重占
      }
      // 重占成功 → 继续 ② 解密流程
    }

    try {
      // ── ② 逐角色：MinIO 读 C_outer → decryptOuterFile → C_inner 写 MinIO（事务外外部 I/O，逐家逐文件串行）──
      const written: Array<{ role: EnvelopeRole; objectKey: string; cInner: Buffer }> = [];
      for (const [role] of roles) {
        const assetId = submission[DUAL_ROLE_ASSET_KEYS[role]] as string | null;
        if (!assetId) {
          throw new BadRequestException({
            error: `信封声明了 ${role} 密封件但提交记录无对应资产引用`, code: 'FILE_RECORD_MISSING',
          });
        }
        const asset = await this.prisma.fileAsset.findUnique({ where: { id: assetId } });
        if (!asset) throw new BadRequestException({ error: `投递文件记录缺失: ${assetId}`, code: 'FILE_RECORD_MISSING' });
        // 读密文口径 sealedPath 优先：存量记录的 sealedPath 是旧方式补传（2026-12-07 退役）写入的补传件，没有的回退 key
        const readKey = asset.sealedPath || asset.key;
        const stream = await minioClient.getObject(MINIO_BUCKET, readKey);
        const cOuter = await streamToBuffer(stream);
        const cInner = await this.dualEnvelope.decryptOuterFile(envelope, role, cOuter, adminPrivateKey);
        const objectKey = `bid-inner/${projectId}/${bidSupplierId}/${role}.inner`;
        try {
          await minioClient.putObject(MINIO_BUCKET, objectKey, cInner, cInner.length, {
            'Content-Type': 'application/octet-stream',
          });
        } catch (err) {
          this.logger.error(`decrypt-outer MinIO putObject failed: ${objectKey}`, (err as Error).stack);
          throw new BadRequestException({ error: '文件存储失败，请重试', code: 'STORAGE_FAILED' });
        }
        written.push({ role, objectKey, cInner });
      }

      // ── ③ 短事务终局：C_inner 资产落库（归属链）+ 监督日志 + 审计
      //    （outerDecryptedAt 已由 ① 抢占写入，此处只补 innerAssets）──
      const innerAssets: Record<string, string> = {};
      const doneAt = new Date();
      await this.prisma.$transaction(async (tx) => {
        for (const w of written) {
          const asset = await tx.fileAsset.create({
            data: {
              key: w.objectKey,
              originalName: `${w.role}.inner`,
              mimeType: 'application/octet-stream',
              size: w.cInner.length,
              sha256: await sha256Hex(w.cInner),
              category: 'bid_inner_ciphertext',
              clientEncrypted: false, // 服务端写入的中间密文（非客户端直传产物）——Task 12 契约
              encrypted: true,
              uploaderId: actorId ?? null,
            },
          });
          innerAssets[w.role] = asset.id;
        }
        await tx.supplierBidSubmission.update({
          where: { supplierId_projectId: { supplierId: submissionSupplierId, projectId } },
          data: { innerAssets: innerAssets as unknown as Prisma.InputJsonValue },
        });
        await tx.bidSupervisionLog.create({
          data: {
            projectId, time: doneAt, role: '开标主持人', target: supplierName, action: '管理方解外层',
            result: `${written.length} 个角色密封件解外层完成（C_inner 已归属，开标前仍不可读）`, riskFlag: '无',
          },
        });
        if (actorId) {
          await tx.auditLog.create({
            data: {
              userId: actorId, action: 'BID_DECRYPT_OUTER', resourceType: `BidSupplier:${bidSupplierId}`,
              details: { projectId, roles: written.map(w => w.role), innerAssets },
            },
          });
        }
      });

      // 事务提交后广播（失败不回滚假通知，同 decryptSupplier 模式）
      this.gateway?.notifySupervisionLog(projectId, {
        role: '开标主持人', action: '管理方解外层', target: supplierName,
        result: `${written.length} 个角色密封件解外层完成（C_inner 已归属，开标前仍不可读）`, riskFlag: '无',
      });

      return {
        supplierId: bidSupplierId, supplierName, success: true,
        roles: written.map(w => w.role), innerAssets,
      };
    } catch (e) {
      // 失败回滚抢占（条件更新 outerDecryptedAt=claimAt，值变了就不动）：
      // 复原 null 后主持人可直接重试——旧方式已没有供应商补传通道（2026-12-07 退役）
      await this.prisma.supplierBidSubmission.updateMany({
        where: { supplierId: submissionSupplierId, projectId, outerDecryptedAt: claimAt },
        data: { outerDecryptedAt: null },
      }).catch(() => {});
      throw e;
    }
  }

  /**
   * dual-v3（Task10，附录 §5.D）：主持端解外层 v3 分支。
   * 与 v2 的差异：
   *  - 信封唯一事实源=SubmissionVersion 冻结快照（submission.envelope 仅冗余展示）
   *  - 每角色独立 kadmin.adminCertId（管理方证书轮转后，历史版本信封仍可解——不再顶层一次）
   *  - C_outer 完整性闸：读出密文 sha256 == 信封声明 outerSha256（暂存件调包检测）
   *  - DecryptExecution 槽位（submissionId+revision+phase 唯一）fence CAS：每次尝试 fence+1，
   *    终局写须持有本 attempt 的 fence——旧 attempt 晚到不得覆盖新 attempt 的终局
   *  - 对象键含 revision+attempt：`bid-inner/{projectId}/{bidSupplierId}/{role}.{revision}.{attempt}.inner`
   */
  private async decryptOuterOneV3(
    projectId: string,
    bidSupplierId: string,
    actorId: string | undefined,
    submission: { id: string; supplierId: string; revision: number; outerDecryptedAt: Date | null; innerAssets: unknown },
    supplierName: string,
  ): Promise<DecryptOuterDetail> {
    const versionRow = await this.prisma.submissionVersion.findUnique({
      where: { submissionId_revision: { submissionId: submission.id, revision: submission.revision } },
    });
    if (!versionRow) {
      throw new BadRequestException({ error: '版本快照缺失，无法解外层', code: 'VERSION_SNAPSHOT_MISSING' });
    }
    const env = versionRow.envelope as unknown as DualV3Envelope;
    const roles = (Object.entries(env.files ?? {}) as Array<[EnvelopeRole, DualV3FileEntry]>)
      .filter(([, entry]) => !!entry);
    if (roles.length === 0) {
      throw new BadRequestException({ error: '信封缺失或为空，无法解外层', code: 'ENVELOPE_MISSING' });
    }
    if (submission.outerDecryptedAt && submission.innerAssets !== null) {
      return { supplierId: bidSupplierId, supplierName, skipped: true };
    }
    await assertDecryptCheckInQuorum(this.prisma, projectId);

    // ── DecryptExecution 槽位（fence 每尝试 +1；attempt=fence 序号入对象键）──
    // P3-13（2026-11-20 全链路审查）：fence 槽位登记挪至 outerDecryptedAt 抢占成功之后——
    // 原顺序（upsert 先行）下并发第二笔在 skipped 路径也会 fence+1，把在途第一笔的终局写
    // 顶成 STALE_ATTEMPT（白工重试）。抢占成功才登记 attempt，skipped 路径零副作用。
    const claimAt = new Date();
    const claim = await this.prisma.supplierBidSubmission.updateMany({
      where: { supplierId: submission.supplierId, projectId, outerDecryptedAt: null },
      data: { outerDecryptedAt: claimAt },
    });
    if (claim.count === 0) {
      const fresh = await this.prisma.supplierBidSubmission.findUnique({
        where: { supplierId_projectId: { supplierId: submission.supplierId, projectId } },
        select: { innerAssets: true, outerDecryptedAt: true, updatedAt: true },
      });
      if (!fresh || fresh.innerAssets !== null || fresh.outerDecryptedAt === null
        || fresh.updatedAt >= new Date(Date.now() - 60_000)) {
        return { supplierId: bidSupplierId, supplierName, skipped: true };
      }
      const takeover = await this.prisma.supplierBidSubmission.updateMany({
        where: {
          supplierId: submission.supplierId, projectId,
          outerDecryptedAt: fresh.outerDecryptedAt,
          updatedAt: { lt: new Date(Date.now() - 60_000) },
        },
        data: { outerDecryptedAt: claimAt },
      });
      if (takeover.count === 0) {
        return { supplierId: bidSupplierId, supplierName, skipped: true };
      }
    }

    // ── DecryptExecution 槽位（抢占成功后登记；fence 每尝试 +1，attempt=fence 序号入对象键）──
    const leaseUntil = new Date(Date.now() + 120_000);
    const slot = await this.prisma.decryptExecution.upsert({
      where: { submissionId_revision_phase: { submissionId: submission.id, revision: submission.revision, phase: 'outer' } },
      create: {
        submissionId: submission.id, revision: submission.revision, phase: 'outer',
        attemptId: randomUUID(), fence: 1, leaseUntil, status: 'RUNNING',
      },
      update: { fence: { increment: 1 }, attemptId: randomUUID(), leaseUntil, status: 'RUNNING' },
    });
    const attempt = slot.fence;

    try {
      // ── 逐角色两遍流（Task 11 分块化）：pass1 流式哈希闸（调包件不解密直接拒）→
      //    每角色私钥解封 DEK_A → pass2 分块解密经队列桥 Readable 流式写 MinIO。
      //    C_outer/C_inner 全程不整驻内存（500MB 投标不 OOM）；CBC+PKCS#7 解外层恰剥
      //    一块填充——C_inner 尺寸 = outerBytes - 16（putObject 已知 size 的依据）──
      const written: Array<{ role: EnvelopeRole; objectKey: string; innerBytes: number; innerSha256: string }> = [];
      for (const [role, entry] of roles) {
        const asset = await this.prisma.fileAsset.findUnique({ where: { id: entry.assetId } });
        if (!asset) throw new BadRequestException({ error: `投递文件记录缺失: ${entry.assetId}`, code: 'FILE_RECORD_MISSING' });
        const readKey = asset.sealedPath || asset.key;
        // pass1：C_outer 完整性闸（原生流式 SHA-256——闸语义/文案与整读版逐字一致，先于任何解密）
        const gateHash = crypto.createHash('sha256');
        for await (const chunk of await minioClient.getObject(MINIO_BUCKET, readKey)) {
          gateHash.update(chunk);
        }
        if (gateHash.digest('hex') !== entry.outerSha256) {
          throw new BadRequestException({ error: `${role} 外层密文哈希与信封声明不符（疑似暂存件被调包）`, code: 'OUTER_HASH_MISMATCH' });
        }
        let adminPrivateKey: string;
        try {
          adminPrivateKey = await this.adminKey.readPrivateKey(entry.kadmin.adminCertId);
        } catch {
          throw new BadRequestException({ error: '开标解密服务暂不可用（管理方证书私钥未就绪），请联系管理员', code: 'ADMIN_KEY_UNAVAILABLE' });
        }
        const dek = await this.dualEnvelope.unwrapOuterDekV3(entry, adminPrivateKey);
        // pass2（P0-4 有界背压流）：二读 C_outer → 原生 OpenSSL 分块解密 → 1MiB PassThrough 背压流 → putObject。
        // 原生 SM4 吞吐 (~170 MB/s) 可高于弱网 MinIO 上传，有界背压将缓冲锁死在 1MiB 内；
        // TOCTOU 闸前置到 decipher.final() 之前，调包件在末块写出前即中止并经 decryptErr 原样抛出。
        const objectKey = `bid-inner/${projectId}/${bidSupplierId}/${role}.${submission.revision}.${attempt}.inner`;
        // 尺寸不变量（Task 11 minor① + Minor #2）：C_inner 本身是 SM4-CBC 密文恒 16 字节对齐 → 外层
        // PKCS#7 填充恒为一整块 16B → innerBytes = outerBytes − 16 对一切良构信封恒成立；
        // 畸形信封声明 outerBytes < 16 时直接归因 OUTER_DECRYPT_FAILED，不误归因为 STORAGE_FAILED。
        if (!Number.isSafeInteger(entry.outerBytes) || entry.outerBytes < 16) {
          throw new BadRequestException({
            error: '外层密文长度异常，解密失败',
            code: 'OUTER_DECRYPT_FAILED',
          });
        }
        const outerStream = await minioClient.getObject(MINIO_BUCKET, readKey);
        const expectedInnerBytes = entry.outerBytes - 16;
        if (expectedInnerBytes === 0) {
          // 0 字节内层：先完成 pass2 校验并断言解出长度恰为 0，避免 minio size=0 短路或非 CBC 畸形密文误落空对象
          let meta: { plainBytes: number; plainSha256: string };
          try {
            meta = await this.dualEnvelope.decryptOuterStreamV3(
              outerStream,
              dek,
              () => {},
              entry.outerSha256,
            );
          } finally {
            outerStream.destroy();
          }
          if (meta.plainBytes !== 0) {
            throw new BadRequestException({
              error: '外层密文解密结果与声明长度不一致',
              code: 'OUTER_DECRYPT_FAILED',
            });
          }
          try {
            await minioClient.putObject(MINIO_BUCKET, objectKey, Buffer.alloc(0), 0, {
              'Content-Type': 'application/octet-stream',
            });
          } catch (err) {
            this.logger.error(`decrypt-outer-v3 MinIO putObject failed: ${objectKey}`, (err as Error).stack);
            throw new BadRequestException({ error: '文件存储失败，请重试', code: 'STORAGE_FAILED' });
          }
          written.push({ role, objectKey, innerBytes: meta.plainBytes, innerSha256: meta.plainSha256 });
          continue;
        }

        // Critical #1：经 attachMinioErrorBridge 桥接错误到 minio@8.0.7 uploadStream/readAsBuffer，
        // 彻底消除 passThrough.destroy(err) 在 >8MiB 分片上传或早于挂监听时导致的永久挂死
        const passThrough = attachMinioErrorBridge(
          new PassThrough({ highWaterMark: PASS2_BUFFER_HWM }),
        );
        let decryptErr: unknown = null;
        let uploadAborted = false;
        const putPromise = minioClient.putObject(
          MINIO_BUCKET,
          objectKey,
          passThrough,
          expectedInnerBytes,
          { 'Content-Type': 'application/octet-stream' },
        );
        putPromise.catch(() => {}); // decryptPromise 先拒时吸收后续中止拒绝，防 unhandledRejection
        const decryptPromise = this.dualEnvelope
          .decryptOuterStreamV3(
            outerStream,
            dek,
            async (chunk) => {
              if (passThrough.destroyed || uploadAborted) return;
              if (!passThrough.write(chunk)) {
                await onceDrainOrClose(passThrough);
              }
            },
            entry.outerSha256,
          )
          .then(
            (meta) => {
              if (!passThrough.destroyed) passThrough.end();
              return meta;
            },
            (error: unknown) => {
              if (!uploadAborted) decryptErr = error;
              if (!passThrough.destroyed) {
                passThrough.destroy(error instanceof Error ? error : new Error(String(error)));
              }
              throw error;
            },
          );
        decryptPromise.catch(() => {}); // 上传先失败路径防 unhandledRejection
        try {
          const [, { plainBytes, plainSha256 }] = await Promise.all([putPromise, decryptPromise]);
          written.push({ role, objectKey, innerBytes: plainBytes, innerSha256: plainSha256 });
        } catch (err) {
          if (decryptErr) {
            uploadAborted = true;
            outerStream.destroy();
            if (!passThrough.destroyed) passThrough.destroy();
            throw decryptErr;
          }
          uploadAborted = true;
          outerStream.destroy();
          if (!passThrough.destroyed) passThrough.destroy();
          this.logger.error(`decrypt-outer-v3 MinIO putObject failed: ${objectKey}`, (err as Error).stack);
          throw new BadRequestException({ error: '文件存储失败，请重试', code: 'STORAGE_FAILED' });
        }
      }

      // ── 短事务终局：fence CAS（旧 attempt 不得写终局）→ C_inner 归属链 + 监督日志 + 审计 ──
      const innerAssets: Record<string, string> = {};
      const doneAt = new Date();
      await this.prisma.$transaction(async (tx) => {
        const fenceClaim = await tx.decryptExecution.updateMany({
          where: { id: slot.id, fence: attempt, status: { not: 'SUCCESS' } },
          data: { status: 'SUCCESS' },
        });
        if (fenceClaim.count === 0) {
          throw new ConflictException({ error: '解外层尝试已被新尝试接管，本次产物作废', code: 'STALE_ATTEMPT' });
        }
        for (const w of written) {
          const asset = await tx.fileAsset.create({
            data: {
              key: w.objectKey,
              originalName: `${w.role}.inner`,
              mimeType: 'application/octet-stream',
              size: w.innerBytes,      // 流式计数（Task 11：Buffer 不再驻留）
              sha256: w.innerSha256,   // 流式增量哈希
              category: 'bid_inner_ciphertext',
              clientEncrypted: false,
              encrypted: true,
              uploaderId: actorId ?? null,
            },
          });
          innerAssets[w.role] = asset.id;
        }
        await tx.supplierBidSubmission.update({
          where: { supplierId_projectId: { supplierId: submission.supplierId, projectId } },
          data: { innerAssets: innerAssets as unknown as Prisma.InputJsonValue },
        });
        await tx.bidSupervisionLog.create({
          data: {
            projectId, time: doneAt, role: '开标主持人', target: supplierName, action: '管理方解外层（v3）',
            result: `${written.length} 个角色密封件解外层完成（revision=${submission.revision} attempt=${attempt}，C_inner 已归属，开标前仍不可读）`, riskFlag: '无',
          },
        });
        if (actorId) {
          await tx.auditLog.create({
            data: {
              userId: actorId, action: 'BID_DECRYPT_OUTER_V3', resourceType: `BidSupplier:${bidSupplierId}`,
              details: { projectId, revision: submission.revision, attempt, roles: written.map(w => w.role), innerAssets },
            },
          });
        }
      });

      this.gateway?.notifySupervisionLog(projectId, {
        role: '开标主持人', action: '管理方解外层（v3）', target: supplierName,
        result: `${written.length} 个角色密封件解外层完成（revision=${submission.revision} attempt=${attempt}）`, riskFlag: '无',
      });

      return {
        supplierId: bidSupplierId, supplierName, success: true,
        roles: written.map(w => w.role), innerAssets,
      };
    } catch (e) {
      // 槽位标 FAILED（仅当仍持有本 attempt 的 fence——勿覆盖新 attempt 状态）
      await this.prisma.decryptExecution.updateMany({
        where: { id: slot.id, fence: attempt },
        data: { status: 'FAILED' },
      }).catch(() => {});
      // 失败回滚 outerDecryptedAt（条件更新防覆盖并发补传重置），复原 null 后可直接重试
      await this.prisma.supplierBidSubmission.updateMany({
        where: { supplierId: submission.supplierId, projectId, outerDecryptedAt: claimAt },
        data: { outerDecryptedAt: null },
      }).catch(() => {});
      throw e;
    }
  }

  async adjudicateDecryptFault(
    projectId: string,
    supplierId: string,
    attribution: 'BIDDER' | 'PLATFORM' | 'RESET_PENDING',
    reason: string,
    actorId?: string,
  ) {
    if (!reason?.trim()) {
      throw new BadRequestException({ error: '裁决原因必填（写入监督日志与审计）', code: 'REASON_REQUIRED' });
    }
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId }, select: { stage: true, name: true, procurementMethod: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (project.stage !== 'OPENING') {
      throw new BadRequestException({ error: '仅开标阶段可裁决解密失败归因', code: 'PROJECT_NOT_OPENING' });
    }
    // 惰性归因先跑一次（幂等）：主持端直接从待裁决清单进入时，UNKNOWN 标记可能尚未落库
    await this.bidService.attributePendingDualSuppliers(projectId, project.procurementMethod);

    const bidSupplier = await this.prisma.bidSupplier.findFirst({ where: { projectId, id: supplierId } });
    if (!bidSupplier) throw new BadRequestException({ error: '供应商投标记录不存在', code: 'NOT_FOUND' });
    const { supplierName } = bidSupplier;
    const session = await this.prisma.bidOpeningSession.findUnique({
      where: { projectId }, select: { decryptWindowEnd: true },
    });
    const windowOpen = !!session?.decryptWindowEnd && session.decryptWindowEnd.getTime() > Date.now();

    if (attribution === 'RESET_PENDING') {
      if (!windowOpen) {
        throw new ConflictException({ error: '解密窗口已关闭，请先延长解密窗口再重置解密机会', code: 'DECRYPT_WINDOW_CLOSED' });
      }
      const isDanger = bidSupplier.decryptStatus === 'DANGER' && bidSupplier.dangerAttribution !== 'BIDDER';
      const isUnknownPending = bidSupplier.decryptStatus === 'PENDING' && bidSupplier.dangerAttribution === 'UNKNOWN';
      if (!isDanger && !isUnknownPending) {
        throw new BadRequestException({ error: '仅「解密异常」或「待裁决」状态的供应商可重置解密机会', code: 'NOT_RESETTABLE' });
      }
      await this.prisma.$transaction(async (tx) => {
        await tx.bidSupplier.update({
          where: { id: supplierId },
          data: { decryptStatus: 'PENDING', decryptError: null, dangerAttribution: null, decryptedAt: null },
        });
        await tx.bidSupervisionLog.create({
          data: {
            projectId, time: new Date(), role: '开标主持人', target: supplierName,
            action: '重置解密机会', result: `重置为 PENDING（解密窗口内可重试）：${reason}`, riskFlag: '中',
          },
        });
        if (actorId) {
          await tx.auditLog.create({
            data: { userId: actorId, action: 'BID_DECRYPT_ADJUDGE', resourceType: `${supplierName}:${supplierId}`, details: { projectId, attribution, reason } },
          });
        }
      });
      if (bidSupplier.supplierId) notifySupplierDecryptAttribution(this.prisma, this.notificationService, bidSupplier.supplierId, supplierName, projectId, 'RESET_PENDING');
      return { adjudged: true, supplierId, supplierName, attribution };
    }

    // BIDDER / PLATFORM 终局裁决
    // 纠错通道：已归因 BIDDER 的 DANGER 家允许改判 PLATFORM（撤销判定更正为撤回）；
    // BIDDER→RESET_PENDING 仍拒绝（见上 RESET_PENDING 分支，视为撤销不可逆）。
    const isRejudge = bidSupplier.dangerAttribution === 'BIDDER'
      && bidSupplier.decryptStatus === 'DANGER'
      && attribution === 'PLATFORM';
    if (bidSupplier.dangerAttribution !== 'UNKNOWN' && !isRejudge) {
      throw new BadRequestException({
        error: bidSupplier.dangerAttribution
          ? `该供应商已归因（${bidSupplier.dangerAttribution}），无需重复裁决`
          : '该供应商无待裁决归因（仅 UNKNOWN 家可裁决）',
        code: 'NOT_UNKNOWN',
      });
    }
    // 监督日志里的归因判定（开标大厅监督视图与开标文件包都原样带出）与发给供应商的通知、开评标管理端的裁决弹窗用同一套文件称谓；
    // 归因写作中文名（与开评标管理端徽标同词），落库的 decryptError 与监督日志都不带枚举码
    const { bidLabel } = decryptFaultDocumentLabels(project.procurementMethod);
    const ATTRIBUTION_LABEL = { BIDDER: '投标人责任', PLATFORM: '平台责任' } as const;
    const RESULT_TEXT = {
      BIDDER: `归因判定：投标人责任——因投标人原因未完成解密，视为撤销${bidLabel}`,
      PLATFORM: `归因判定：平台责任——因平台原因未完成解密，视为撤回${bidLabel}`,
    } as const;
    await this.prisma.$transaction(async (tx) => {
      // 已 DANGER（双闸失败家/改判家）仅落归因；PENDING 家同时落终局态。
      // Task 15 顺带 Minor：改判（BIDDER→PLATFORM）时同步改写 decryptError，消除与归因字段矛盾的「投标人过错」残留文案
      const data: Prisma.BidSupplierUpdateInput = bidSupplier.decryptStatus === 'DANGER'
        ? (isRejudge
            ? { dangerAttribution: attribution, decryptError: `归因改判（平台责任）：${reason}` }
            : { dangerAttribution: attribution })
        : { decryptStatus: 'DANGER', confirmStatus: 'EXCEPTION', decryptError: `归因裁决（${ATTRIBUTION_LABEL[attribution]}）：${reason}`, dangerAttribution: attribution };
      await tx.bidSupplier.update({ where: { id: supplierId }, data });
      await tx.bidSupervisionLog.create({
        data: {
          projectId, time: new Date(), role: '开标主持人', target: supplierName,
          action: '解密失败归因裁决',
          result: isRejudge
            ? `归因改判：投标人责任→平台责任——因平台原因未完成解密，视为撤回${bidLabel}（原因：${reason}）`
            : `${RESULT_TEXT[attribution]}（原因：${reason}）`,
          riskFlag: '高风险',
        },
      });
      if (actorId) {
        await tx.auditLog.create({
          data: {
            userId: actorId, action: 'BID_DECRYPT_ADJUDGE', resourceType: `${supplierName}:${supplierId}`,
            details: isRejudge ? { projectId, attribution, reason, rejudgedFrom: 'BIDDER' } : { projectId, attribution, reason },
          },
        });
      }
    });
    this.gateway?.notifyDecryptStatus(projectId, supplierId, supplierName, 'DANGER');
    if (bidSupplier.supplierId) notifySupplierDecryptAttribution(this.prisma, this.notificationService, bidSupplier.supplierId, supplierName, projectId, attribution, project.procurementMethod);
    // 裁决完成=该供应商 DANGER 待办的「联系主持人」指引失效（2026-11-02 评审采纳：
    // 提前从事项自然终点消解，不必等项目终局；link 与创建点全等）
    this.notificationService
      .resolveActionable('BID_DECRYPT_FAILED', `/my-bids/${projectId}/opening-hall`)
      .catch(() => {});
    // 终局即固化（A）：归因裁决为终局态写入，若全体已终局则自动固化开标文件包（幂等、不阻塞）
    void this.bidService.autoHandoverIfDone(projectId, '解密归因裁决');
    return { adjudged: true, supplierId, supplierName, attribution };
  }

  /**
   * 主持人显式确认接受供应商解密失败（不可恢复），将供应商标记为 EXCEPTION 终局态。
   * 仅 OPENING 阶段、decryptStatus=DANGER 时可调用。
   */
  async acceptSupplierDanger(projectId: string, supplierId: string, reason: string, actorId?: string) {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId }, select: { stage: true, name: true },
    });
    if (!project) throw new BadRequestException({ error: '项目不存在', code: 'NOT_FOUND' });
    if (project.stage !== 'OPENING') {
      throw new BadRequestException({ error: '仅开标阶段可操作', code: 'PROJECT_NOT_OPENING' });
    }

    const bidSupplier = await this.prisma.bidSupplier.findFirst({
      where: { projectId, id: supplierId },
    });
    if (!bidSupplier) throw new BadRequestException({ error: '供应商投标记录不存在', code: 'NOT_FOUND' });
    // P1-1：解密窗口到期后允许对 PENDING/RUNNING 未解密供应商定性——否则三面卡死
    // （解密 403 DECRYPT_WINDOW_CLOSED / 本端点 400 / completeOpening 409 OPENING_NOT_DONE），
    // 唯一出路「重新组建会话延长窗口」无任何提示。窗口未过期时仍仅 DANGER 可定性。
    const session = await this.prisma.bidOpeningSession.findUnique({
      where: { projectId },
      select: { decryptWindowEnd: true },
    });
    const windowExpired = !session || session.decryptWindowEnd.getTime() <= Date.now();
    const undecrypted = bidSupplier.decryptStatus === 'PENDING' || bidSupplier.decryptStatus === 'RUNNING';
    if (bidSupplier.decryptStatus !== 'DANGER' && !(windowExpired && undecrypted)) {
      throw new BadRequestException({ error: '仅「解密异常」状态的供应商可确认接受', code: 'NOT_DANGER' });
    }

    const finalReason = windowExpired && undecrypted
      ? `解密窗口已过期未解密：${reason}`
      : (bidSupplier.decryptError || reason);

    await this.prisma.$transaction(async (tx) => {
      await tx.bidSupplier.update({
        where: { id: supplierId },
        data: { decryptStatus: 'DANGER', confirmStatus: 'EXCEPTION', decryptError: finalReason },
      });
      await tx.bidSupervisionLog.create({
        data: {
          projectId, time: new Date(), role: '开标主持人', target: bidSupplier.supplierName,
          action: '确认接受解密失败', result: windowExpired && undecrypted ? finalReason : reason, riskFlag: '高风险',
        },
      });
      if (actorId) {
        await tx.auditLog.create({
          data: { userId: actorId, action: 'BID_ACCEPT_DANGER', resourceType: `${bidSupplier.supplierName}:${supplierId}`, details: { projectId, reason } },
        });
      }
    });

    this.gateway?.notifySupervisionLog(projectId, {
      role: '开标主持人', action: '确认接受解密失败', target: bidSupplier.supplierName,
      result: windowExpired && undecrypted ? finalReason : reason, riskFlag: '高风险',
    });

    // 终局即固化（A）：接受解密失败为终局态，若全体已终局则自动固化开标文件包（幂等、不阻塞）
    void this.bidService.autoHandoverIfDone(projectId, '主持人接受解密失败');

    return { accepted: true, supplierId, supplierName: bidSupplier.supplierName };
  }
}
