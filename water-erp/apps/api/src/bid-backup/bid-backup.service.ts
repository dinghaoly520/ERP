import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import * as crypto from 'crypto';
import { streamToBuffer } from '../announcement/bid-document.crypto';
import { PrismaService } from '../prisma/prisma.service';
import { minioClient, MINIO_BUCKET } from '../upload/minio.client';

/** 'bond' 仅 dual-v2 新轨投递会产生（旧轨 bond 为程序性明文文件不备份）；verify/reconcile 仍只巡检三标书角色。 */
export type BackupFileRole = 'technical' | 'business' | 'coverLetter' | 'bond';

/** 封标时暂存的备份元数据（putObject 成功后，在事务内固化为 BidFileBackup 行） */
export interface StagedBackup {
  fileAssetId: string;
  fileRole: BackupFileRole;
  backupKey: string;
  sealedPath: string;
  wrappedDek: string;
  ciphertextSha256: string;
  plaintextSha256: string | null;
  size: number;
}

export interface BackupVerifyFileResult {
  fileRole: BackupFileRole;
  status: 'consistent' | 'tampered' | 'missing';
  backupIntact: boolean | null;
  sealedMatchesBackup: boolean | null;
  recordedSha256: string | null;
  backupSha256: string | null;
  sealedSha256: string | null;
  backupSource: string | null;
  submittedAt: Date | null;
}

export interface BackupVerifyResult {
  projectId: string;
  supplierId: string;
  receiptNo: string | null;
  overall: 'consistent' | 'tampered' | 'missing';
  perFile: BackupVerifyFileResult[];
}

const CRYPTO_VERSION = 'envelope-v1';

@Injectable()
export class BidBackupService {
  private readonly logger = new Logger(BidBackupService.name);
  /** opt-out：默认开启；设 BID_BACKUP_ENABLED=false 关停回到现状 */
  private readonly enabled = process.env.BID_BACKUP_ENABLED !== 'false';

  constructor(private readonly prisma: PrismaService) {}

  isEnabled(): boolean {
    return this.enabled;
  }

  /** 备份对象键：独立前缀 sealed-backup/，与 sealed/ 隔离；现有删除路径不触碰此前缀 */
  buildBackupKey(projectId: string, supplierId: string, fileRole: BackupFileRole, sealedPath: string): string {
    const basename = sealedPath.split('/').pop() || `${fileRole}.enc`;
    return `sealed-backup/${projectId}/${supplierId}/${fileRole}/${basename}`;
  }

  computeSha256(buf: Buffer): string {
    return crypto.createHash('sha256').update(buf).digest('hex');
  }

  /** 流式计算对象哈希，避免争议核验时将 500MB 密文整块读入内存 */
  async computeStreamSha256(
    stream: AsyncIterable<Buffer | Uint8Array | string>,
  ): Promise<string> {
    const hash = crypto.createHash('sha256');
    for await (const chunk of stream) {
      hash.update(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    return hash.digest('hex');
  }

  /**
   * 封标时调用：将密文 best-effort 备份到独立前缀（sealed-backup/）。
   * - `sourceCopy`（P0-2b 推荐路径）：由 MinIO 服务端 `copyObject` 直接复制，零字节流经 API 内存；
   * - `ciphertext`（旧调用兼容路径）：直接写入内存 Buffer。
   * 失败不抛（不阻断投标），返回 null 表示本次未备份（交由 reconcileMissing 补备或调用方强闸处理）。
   * 只写密文，永不解密。
   */
  async stageBackup(
    input:
      | {
          projectId: string;
          supplierId: string;
          fileRole: BackupFileRole;
          fileAssetId: string;
          sealedPath: string;
          ciphertext: Buffer;
          wrappedDek: string;
          plaintextSha256: string | null;
        }
      | {
          projectId: string;
          supplierId: string;
          fileRole: BackupFileRole;
          fileAssetId: string;
          sealedPath: string;
          sourceCopy: { sourceKey: string; sha256: string; size: number };
          wrappedDek: string;
          plaintextSha256: string | null;
        },
  ): Promise<StagedBackup | null> {
    if (!this.enabled) return null;
    const backupKey = this.buildBackupKey(input.projectId, input.supplierId, input.fileRole, input.sealedPath);

    if ('sourceCopy' in input) {
      const { sourceKey, sha256, size } = input.sourceCopy;
      try {
        // 注意：minio@8.0.7 copyObjectV1 内部会对 source 做 uriResourceEscape，
        // 此处绝不可再套 encodeURI，否则含空格/中文/特殊字符的对象键会被双重转义。
        await minioClient.copyObject(MINIO_BUCKET, backupKey, `/${MINIO_BUCKET}/${sourceKey}`);
      } catch (err) {
        this.logger.warn(
          `投标文件服务端备份复制失败，待后台补备: projectId=${input.projectId} supplierId=${input.supplierId} role=${input.fileRole} backupKey=${backupKey} err=${(err as Error).message}`,
        );
        return null;
      }
      return {
        fileAssetId: input.fileAssetId,
        fileRole: input.fileRole,
        backupKey,
        sealedPath: input.sealedPath,
        wrappedDek: input.wrappedDek,
        ciphertextSha256: sha256,
        plaintextSha256: input.plaintextSha256,
        size,
      };
    }

    const ciphertextSha256 = this.computeSha256(input.ciphertext);
    try {
      await minioClient.putObject(MINIO_BUCKET, backupKey, input.ciphertext, input.ciphertext.length, {
        'Content-Type': 'application/octet-stream',
      });
    } catch (err) {
      this.logger.warn(
        `投标文件备份写入失败，待后台补备: projectId=${input.projectId} supplierId=${input.supplierId} role=${input.fileRole} backupKey=${backupKey} err=${(err as Error).message}`,
      );
      return null;
    }
    return {
      fileAssetId: input.fileAssetId,
      fileRole: input.fileRole,
      backupKey,
      sealedPath: input.sealedPath,
      wrappedDek: input.wrappedDek,
      ciphertextSha256,
      plaintextSha256: input.plaintextSha256,
      size: input.ciphertext.length,
    };
  }

  /** 在 submitBid 事务内调用：把已 staged 的备份固化为 BidFileBackup 行（@@unique 幂等 upsert）。
   *  cryptoVersion 可选覆盖——双信封 v2 投递传 'dual-envelope-v2'（wrappedDek=双 DEK JSON），缺省 envelope-v1。 */
  async persistBackup(
    tx: Prisma.TransactionClient,
    staged: StagedBackup,
    meta: {
      projectId: string;
      supplierId: string;
      receiptNo: string | null;
      submittedAt: Date;
      backupSource: string;
      // ── dual-v3（阶段2.5 T4）：版本维度落列（v2 调用缺省 revision=0）。
      //    submissionId 仅入 meta 不落列——行级经 projectId+supplierId 自然键可解
      //    （建表注释同口径：不设外键级联，备份独立长存）──
      submissionId?: string;
      revision?: number;
      cryptoVersion?: string;
    },
  ): Promise<void> {
    const data = {
      fileAssetId: staged.fileAssetId,
      backupKey: staged.backupKey,
      sealedPath: staged.sealedPath,
      wrappedDek: staged.wrappedDek,
      ciphertextSha256: staged.ciphertextSha256,
      plaintextSha256: staged.plaintextSha256,
      size: staged.size,
      receiptNo: meta.receiptNo,
      submittedAt: meta.submittedAt,
      backupSource: meta.backupSource,
      cryptoVersion: meta.cryptoVersion ?? CRYPTO_VERSION,
    };
    // 阶段2.5 T0：唯一键 [projectId,supplierId,fileRole,revision]——v2 调用不传 revision=0（存量语义不变）
    const revision = (meta as { revision?: number }).revision ?? 0;
    await tx.bidFileBackup.upsert({
      where: {
        projectId_supplierId_fileRole_revision: { supplierId: meta.supplierId, projectId: meta.projectId, fileRole: staged.fileRole, revision },
      },
      update: data,
      create: { projectId: meta.projectId, supplierId: meta.supplierId, fileRole: staged.fileRole, revision, ...data },
    });
  }

  private async lookupReceiptNo(projectId: string, supplierId: string): Promise<string | null> {
    const bs = await this.prisma.bidSupplier.findFirst({ where: { projectId, supplierId }, select: { receiptNo: true } });
    return bs?.receiptNo ?? null;
  }

  /**
   * 争议核验：三方哈希比对，只读密文算哈希，绝不解密、绝不返回内容。
   * a) backupIntact：备份对象自身 sha256 == 入库 ciphertextSha256（备份未被篡改）
   * b) sealedMatchesBackup：开标读取的 sealedPath 密文 sha256 == 备份密文 sha256（开标内容 == 提交内容）
   */
  async verify(projectId: string, supplierId: string, actorId?: string): Promise<BackupVerifyResult> {
    const submission = await this.prisma.supplierBidSubmission.findUnique({
      where: { supplierId_projectId: { supplierId, projectId } },
    });
    const receiptNo = await this.lookupReceiptNo(projectId, supplierId);
    // ── 阶段2.5 T5：版本分派——v3 投递资产列全 null（信封 files[].assetId 承载），
    //    expected 角色改自 SubmissionVersion 快照；锚点（plainSha256）同源交叉 ──
    const isV3 = submission?.envelopeVersion === 'dual-v3';
    let expected: Array<{ role: BackupFileRole; assetId: string }> = [];
    let snapshotEnv: { files?: Record<string, { plainSha256?: string }> } | null = null;
    if (isV3 && submission) {
      const snap = await this.prisma.submissionVersion.findUnique({
        where: { submissionId_revision: { submissionId: submission.id, revision: submission.revision ?? 0 } },
        select: { envelope: true },
      });
      if (snap) {
        snapshotEnv = snap.envelope as { files?: Record<string, { plainSha256?: string }> };
        expected = (Object.entries(snapshotEnv.files ?? {}) as Array<[string, unknown]>)
          .filter(([, e]) => !!e)
          .map(([role]) => ({ role: role as BackupFileRole, assetId: '' }));
      }
      // 快照缺失 → expected 空 → overall=missing（不误判 consistent）
    } else if (submission) {
      expected = ([
        { role: 'technical', assetId: submission.technicalFileAssetId },
        { role: 'business', assetId: submission.businessFileAssetId },
        { role: 'coverLetter', assetId: submission.coverLetterAssetId },
      ].filter(x => !!x.assetId) as Array<{ role: BackupFileRole; assetId: string }>);
    }

    const perFile: BackupVerifyFileResult[] = [];
    for (const e of expected) {
      // 阶段2.5 T0：核验按最新版本行取（revision 降序首行——v3 多版本时取当前）
      const backup = await this.prisma.bidFileBackup.findFirst({
        where: { supplierId, projectId, fileRole: e.role },
        orderBy: { revision: 'desc' },
      });
      if (!backup) {
        perFile.push({ fileRole: e.role, status: 'missing', backupIntact: null, sealedMatchesBackup: null, recordedSha256: null, backupSha256: null, sealedSha256: null, backupSource: null, submittedAt: null });
        continue;
      }
      let backupSha256: string | null = null;
      let sealedSha256: string | null = null;
      try { backupSha256 = await this.computeStreamSha256(await minioClient.getObject(MINIO_BUCKET, backup.backupKey)); } catch { backupSha256 = null; }
      try { sealedSha256 = await this.computeStreamSha256(await minioClient.getObject(MINIO_BUCKET, backup.sealedPath)); } catch { sealedSha256 = null; }
      const backupIntact = backupSha256 !== null && backupSha256 === backup.ciphertextSha256;
      const sealedMatchesBackup = backupSha256 !== null && sealedSha256 !== null && sealedSha256 === backupSha256;
      // T5：v3 锚点交叉——备份明文哈希须等于信封快照声明值（平台无钥可解 DEK 是设计，
      // 完整性=密文哈希自证 + 明文锚点与签名覆盖快照一致）
      const anchorOk = !isV3 || !snapshotEnv
        || backup.plaintextSha256 === (snapshotEnv.files?.[e.role]?.plainSha256 ?? null);
      const status: BackupVerifyFileResult['status'] = backupIntact && sealedMatchesBackup && anchorOk ? 'consistent' : 'tampered';
      perFile.push({ fileRole: e.role, status, backupIntact, sealedMatchesBackup, recordedSha256: backup.ciphertextSha256, backupSha256, sealedSha256, backupSource: backup.backupSource, submittedAt: backup.submittedAt });
    }

    let overall: BackupVerifyResult['overall'];
    if (perFile.length === 0) overall = 'missing';
    else if (perFile.some(f => f.status === 'tampered')) overall = 'tampered';
    else if (perFile.some(f => f.status === 'missing')) overall = 'missing';
    else overall = 'consistent';

    if (actorId) {
      await this.prisma.auditLog.create({
        data: {
          userId: actorId,
          action: 'BID_BACKUP_VERIFY',
          resourceType: 'sealed-bid-backup',
          resourceId: `${projectId}:${supplierId}`,
          details: { overall, perFile: perFile.map(f => ({ role: f.fileRole, status: f.status })) },
        },
      }).catch(() => {}); // 审计失败不影响核验结果
    }
    return { projectId, supplierId, receiptNo, overall, perFile };
  }

  /**
   * 每 15 分钟：为已提交但缺备份的记录，从 sealedPath 读密文补齐。仍只碰密文，不解密。
   * v3 投递天然 no-op：reconcile 候选读资产列/sealedKey（v3 全 null→candidates 空）——
   * v3 备份由投递/补传事务内固化，无补账路径需求（阶段2.5 T5 裁定）。
   */
  @Cron('*/15 * * * *')
  async reconcileMissing(): Promise<number> {
    if (!this.enabled) return 0;
    const submissions = await this.prisma.supplierBidSubmission.findMany({
      where: { status: 'submitted' },
      select: {
        id: true, supplierId: true, projectId: true, submittedAt: true,
        technicalFileAssetId: true, businessFileAssetId: true, coverLetterAssetId: true,
        technicalSealedKey: true, businessSealedKey: true, coverLetterSealedKey: true,
      },
    });
    let fixed = 0;
    for (const sub of submissions) {
      const candidates: Array<{ role: BackupFileRole; assetId: string | null; sealedKey: string | null }> = [
        { role: 'technical', assetId: sub.technicalFileAssetId, sealedKey: sub.technicalSealedKey },
        { role: 'business', assetId: sub.businessFileAssetId, sealedKey: sub.businessSealedKey },
        { role: 'coverLetter', assetId: sub.coverLetterAssetId, sealedKey: sub.coverLetterSealedKey },
      ];
      for (const c of candidates) {
        if (!c.assetId || !c.sealedKey) continue; // 无该文件或 legacy 未封标 → 跳过
        // 阶段2.5 T0：补账存在性查任意版本（有任一版本即不重复补）
        const existing = await this.prisma.bidFileBackup.findFirst({
          where: { supplierId: sub.supplierId, projectId: sub.projectId, fileRole: c.role },
        });
        if (existing) continue;
        try {
          const asset = await this.prisma.fileAsset.findUnique({ where: { id: c.assetId } });
          if (!asset?.sealedPath) continue;
          const ciphertext = await streamToBuffer(await minioClient.getObject(MINIO_BUCKET, asset.sealedPath));
          const staged: StagedBackup = {
            fileAssetId: c.assetId,
            fileRole: c.role,
            backupKey: this.buildBackupKey(sub.projectId, sub.supplierId, c.role, asset.sealedPath),
            sealedPath: asset.sealedPath,
            wrappedDek: c.sealedKey,
            ciphertextSha256: this.computeSha256(ciphertext),
            plaintextSha256: asset.sha256 ?? null,
            size: ciphertext.length,
          };
          await minioClient.putObject(MINIO_BUCKET, staged.backupKey, ciphertext, ciphertext.length, {
            'Content-Type': 'application/octet-stream',
          });
          const receiptNo = await this.lookupReceiptNo(sub.projectId, sub.supplierId);
          await this.persistBackup(this.prisma, staged, {
            projectId: sub.projectId, supplierId: sub.supplierId, receiptNo,
            submittedAt: sub.submittedAt ?? new Date(), backupSource: 'reconcile',
          });
          fixed++;
        } catch (err) {
          this.logger.warn(`投标文件补备失败: submission=${sub.id} role=${c.role} err=${(err as Error).message}`);
        }
      }
    }
    if (fixed > 0) this.logger.log(`投标文件补备完成：补齐 ${fixed} 份`);
    return fixed;
  }
}
