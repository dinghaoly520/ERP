/* =================================================================
   encrypted-asset.controller — dual-v3 投标密文暂存端点
   阶段2 Task5（附录 §5.B）

   POST /supplier-portal/bid-submissions/:projectId/encrypted-assets
   Multer 单文件（C_outer 密文，diskStorage 落盘）→ 单遍流式传 MinIO 并实算 outerSha256 → 24h 暂存落库
   ================================================================= */
import {
  Controller,
  Post,
  Param,
  Req,
  UploadedFile,
  UseInterceptors,
  HttpCode,
  HttpStatus,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  PayloadTooLargeException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Roles } from '../common/decorators/roles.decorator';
import { Throttle } from '@nestjs/throttler';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { Transform } from 'node:stream';
import { PrismaService } from '../prisma/prisma.service';
import { minioClient, MINIO_BUCKET } from '../upload/minio.client';
import { normalizeMultipartFilename } from '../common/filename-encoding.util';
import { createDiskUploadStorage, unlinkQuietly } from '../common/upload-tmp.util';
import { attachMinioErrorBridge } from '../common/minio-stream-bridge.util';
import { assertStagingFilenameNotArchive } from './bid-file-format.util';

// 500MiB + 32B（两层 CBC padding 余量）——对齐全库单文件 500MB 统一口径（upload/attachment-rules.ts ATTACHMENT_MAX_BYTES）
const MAX_OUTER_BYTES = 500 * 1024 * 1024 + 32;
// 2026-12-13（P0-2b）：改走 diskStorage + 单遍流式哈希上传，20×500MB 并发上传不再整文件驻留内存；
// 无论成功或中途拒绝/异常，finally 必清理临时文件（由 UploadService 启动清扫兜底崩溃孤儿）。
const STREAM_HIGH_WATER_MARK = 1024 * 1024; // 1 MiB 读缓冲：兼顾吞吐与 20 路并发低 RSS（<1GB）

@ApiTags('CA 投标密文暂存')
@Controller('supplier-portal/bid-submissions/:projectId/encrypted-assets')
export class EncryptedAssetController {
  private readonly logger = new Logger(EncryptedAssetController.name);

  constructor(private readonly prisma: PrismaService) {}

  @Post()
  @Roles('supplier')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: createDiskUploadStorage(),
      limits: { fileSize: MAX_OUTER_BYTES, files: 1 },
    }),
  )
  @ApiOperation({ summary: 'dual-v3 密文暂存——服务端实算哈希+24h 过期' })
  async uploadEncryptedAsset(
    @Param('projectId') projectId: string,
    @Req() req: Request,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    const tmpPath = (file as (Express.Multer.File & { path?: string }) | undefined)?.path;
    try {
      if (!file) throw new BadRequestException({ error: '缺少密文文件', code: 'NO_FILE' });

      const userId = (req as any).user?.sub;
      const supplier = await this.prisma.supplier.findUnique({ where: { userId } });
      if (!supplier) throw new ForbiddenException({ error: '供应商不存在', code: 'SUPPLIER_NOT_FOUND' });

      // P3-3（2026-11-20 全链路审查）：暂存资格闸——原实现任意供应商可对任意 projectId 灌
      // 500MB×10/min（已认证存储滥用面，无 TTL 无自动回收）。补「项目存在 + 投递阶段」轻量预检
      //（完整投递资格仍由 submitBid 的 assertCanSubmitBid 把关——暂存端点不重复公司/邀请域判定，
      // 仅堵无项目与已开标项目的滥用）；临时过期同拦（与投递闸同口径）。
      const project = await this.prisma.bidProject.findUnique({
        where: { id: projectId },
        select: { stage: true, deadline: true },
      });
      if (!project) throw new BadRequestException({ error: '投标项目不存在', code: 'PROJECT_NOT_FOUND' });
      // F2（2026-11-20b 终审）：开标期 dual-v3 补传窗——该供应商已有 dual-v3 submitted 投递时，
      // 暂存步放行（reupload 前端补传卡经本端点上传新 C_outer，reuploadBidV3 强制 OPENING，
      // 无此例外则 P3-3 阶段闸+N11 截标闸把补传链前置步拦死）。补传资格细闸由 reuploadBidV3
      // 自身把守（版本冻结/归属/六闸）；本例外只认「已投递 dual-v3」最小面。
      const reuploadWindowOpen =
        project.stage === 'OPENING' &&
        !!(await this.prisma.supplierBidSubmission.findFirst({
          where: { supplierId: supplier.id, projectId, status: 'submitted', envelopeVersion: 'dual-v3' },
          select: { id: true },
        }));
      if (!reuploadWindowOpen && project.stage !== 'DOWNLOAD' && project.stage !== 'SUBMIT') {
        throw new ConflictException({ error: '项目不在投递阶段，不可暂存投标密文', code: 'PROJECT_NOT_SUBMITTING' });
      }
      // N11（2026-11-20b 复核轮）：截标闸——截标已过、按时开标未推进（stage 仍 SUBMIT）的窗口期
      // 不可再暂存 500MB×10/min（投递本身有事务内 deadline 复查，此处堵纯暂存滥用窗口）。
      // F2：补传窗（OPENING 期）不受截标闸（开标恒晚于截标）。
      if (!reuploadWindowOpen && project.deadline && project.deadline.getTime() < Date.now()) {
        throw new ConflictException({ error: '投标截止时间已过，不可暂存投标密文', code: 'DEADLINE_PASSED' });
      }
      if (supplier.isTemporary && supplier.temporaryExpiresAt && supplier.temporaryExpiresAt < new Date()) {
        throw new ForbiddenException({ error: '临时供应商权限已过期，无法投标', code: 'TEMPORARY_EXPIRED' });
      }

      const normalizedOriginalName = normalizeMultipartFilename(file.originalname);
      // 仅对新投递暂存禁压缩包；OPENING 期补传窗受原版 plainSha256 锁定，兼容存量不拦
      if (!reuploadWindowOpen) {
        assertStagingFilenameNotArchive(normalizedOriginalName);
      }

      // 暂存 24h（v3-staging/ 前缀 + createdAt 可计算过期；未投递残留由 MinIO 级清理脚本处理——
      // category=bid_document 受删除端点硬保护，不走删除端点清理）
      const expiresAt = new Date(Date.now() + 24 * 3600 * 1000);

      let outerSha256: string;
      let outerBytes: number;
      let objectKey: string;

      if (tmpPath) {
        // 生产路径：diskStorage 落盘 → 单遍流式计算 SHA-256 并同步推送 MinIO
        const st = await fs.promises.stat(tmpPath);
        outerBytes = st.size;
        if (outerBytes > MAX_OUTER_BYTES) {
          throw new PayloadTooLargeException({
            error: '文件超过大小上限，请精简文件大小后重新上传',
            code: 'OUTER_TOO_LARGE',
          });
        }
        objectKey = `v3-staging/${projectId}/${supplier.id}/${Date.now()}-${randomUUID().slice(0, 8)}.outer`;
        if (outerBytes === 0) {
          outerSha256 = createHash('sha256').digest('hex');
          try {
            await minioClient.putObject(MINIO_BUCKET, objectKey, Buffer.alloc(0), 0, {
              'Content-Type': 'application/octet-stream',
            });
          } catch (err) {
            this.logger.error(
              `encrypted-asset putObject failed (projectId=${projectId}, key=${objectKey}): ${err instanceof Error ? err.message : String(err)}`,
              err instanceof Error ? err.stack : undefined,
            );
            throw new BadRequestException({ error: '密文存储失败，请重试', code: 'STORAGE_FAILED' });
          }
        } else {
          const hasher = createHash('sha256');
          const hashTransform = new Transform({
            transform(chunk, _enc, cb) {
              hasher.update(chunk);
              cb(null, chunk);
            },
          });
          const readStream = fs.createReadStream(tmpPath, { highWaterMark: STREAM_HIGH_WATER_MARK });
          readStream.on('error', (err) => hashTransform.destroy(err));
          const uploadStream = attachMinioErrorBridge(readStream.pipe(hashTransform));
          try {
            await minioClient.putObject(MINIO_BUCKET, objectKey, uploadStream, outerBytes, {
              'Content-Type': 'application/octet-stream',
            });
          } catch (err) {
            this.logger.error(
              `encrypted-asset putObject failed (projectId=${projectId}, key=${objectKey}): ${err instanceof Error ? err.message : String(err)}`,
              err instanceof Error ? err.stack : undefined,
            );
            throw new BadRequestException({ error: '密文存储失败，请重试', code: 'STORAGE_FAILED' });
          } finally {
            readStream.destroy();
            hashTransform.destroy();
          }
          outerSha256 = hasher.digest('hex');
        }
      } else {
        // 兼容直接传入内存 Buffer 的单测与调用方
        outerSha256 = createHash('sha256').update(file.buffer).digest('hex');
        outerBytes = file.buffer.length;
        if (outerBytes > MAX_OUTER_BYTES) {
          throw new PayloadTooLargeException({
            error: '文件超过大小上限，请精简文件大小后重新上传',
            code: 'OUTER_TOO_LARGE',
          });
        }
        // C1（评审修复）：密文真实落 MinIO——开标 decryptOuterOneV3 以 asset.key 读取本对象；
        // 先写对象后落库（DB 失败至多留 v3-staging/ 孤儿对象，前缀可扫）
        objectKey = `v3-staging/${projectId}/${supplier.id}/${Date.now()}-${outerSha256.slice(0, 8)}.outer`;
        try {
          await minioClient.putObject(MINIO_BUCKET, objectKey, file.buffer, file.buffer.length, {
            'Content-Type': 'application/octet-stream',
          });
        } catch (err) {
          this.logger.error(
            `encrypted-asset putObject failed (projectId=${projectId}, key=${objectKey}): ${err instanceof Error ? err.message : String(err)}`,
            err instanceof Error ? err.stack : undefined,
          );
          throw new BadRequestException({ error: '密文存储失败，请重试', code: 'STORAGE_FAILED' });
        }
      }

      // 暂存记录落库（key=MinIO 对象键——decryptOuterOneV3 读取锚点）
      // originalName：multipart 文件名 latin1 误读归一化（2026-11-13 生产乱码根治——
      // 此名经 #150 继承进 bid_decrypted 后由专家端标书获取直接反显，裸存即乱码）
      const asset = await this.prisma.fileAsset.create({
        data: {
          key: objectKey,
          originalName: normalizedOriginalName,
          mimeType: 'application/octet-stream',
          size: outerBytes,
          sha256: outerSha256,
          category: 'bid_document',
          uploaderId: userId,
        } as any,
      });

      return {
        fileAssetId: asset.id,
        outerSha256,
        outerBytes,
        expiresAt: expiresAt.toISOString(),
      };
    } finally {
      await unlinkQuietly(tmpPath);
    }
  }
}
