/**
 * PMI 附件双轨存储共享工具（2026-11-20）。
 *
 * 背景：PMI 阶段附件（Attachment 表）主轨为容器本地磁盘 uploads/，容器 recreate
 * 即灭失（2026-11-20 生产实录：getAttachmentFile 500 ×3、analyzeProject 静默丢文本）。
 * 本模块提供「本地主轨 + MinIO 副本」双轨读写原语：
 *   - 读：本地优先，miss 回退 MinIO（objectKey 即 MinIO 键——PMI 轨命中副本、
 *     非招标成交引用的 FileAsset 键轨命中本体，两轨皆正确）；
 *   - 写：best-effort 副本，失败绝不阻断本地主轨；
 *   - 删：best-effort 双清。
 *
 * 纯函数模块（直接消费 upload/minio.client 的共享 minioClient，无 DI）——
 * API 主进程与 ai-bid-analysis worker 进程通用。
 * 设计：docs/superpowers/specs/2026-11-20-pmi-attachment-dual-track-design.md
 */
import { Logger } from '@nestjs/common';
import { readFile, stat, unlink } from 'node:fs/promises';
import { minioClient, MINIO_BUCKET } from '../upload/minio.client';
import {
  isAllowedStoredAttachmentKey,
  isPmiOwnedAttachmentKey,
  resolveLocalAttachmentPath,
} from './attachment-key.util';

const logger = new Logger('attachment-object-store');

/** 进日志的键：曾经由客户端自报，经 JSON.stringify 再截断，控制字符伪造不出第二条日志 */
const keyForLog = (objectKey: string): string => JSON.stringify(objectKey).slice(0, 120);

/**
 * 本地优先读附件；两轨皆失返回 null（调用方决定 404 或降级空文本）。
 * 路径只出自 resolveLocalAttachmentPath——键不在三个白名单前缀内、形态不安全，400 且两轨都不碰
 * （2026-12 审计第 2 处：此前的越界拦截只管本地路径，对象存储回退按原始全键取，桶内任意对象读得出）。
 */
export async function readAttachmentBuffer(objectKey: string): Promise<Buffer | null> {
  const localPath = resolveLocalAttachmentPath(objectKey);
  const st = await stat(localPath).catch(() => null);
  if (st?.isFile()) {
    try {
      return await readFile(localPath);
    } catch {
      /* 本地读取竞态失败 → 落 MinIO 副本轨 */
    }
  }
  try {
    const stream = await minioClient.getObject(MINIO_BUCKET, objectKey);
    return await new Promise<Buffer>((resolveP, reject) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => resolveP(Buffer.concat(chunks)));
      stream.on('error', reject);
    });
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code !== 'NoSuchKey') {
      // 非「对象不存在」（网络错/服务不可达）——回退语义优先可用性：按缺失处理但留痕
      logger.warn(
        `MinIO 附件读取失败（按缺失处理）: ${objectKey} — ${(err as Error)?.message ?? err}`,
      );
    }
    return null;
  }
}

/** best-effort 写 MinIO 副本：成功返 true；任何失败 warn 后返 false，绝不抛。 */
export async function writeAttachmentCopy(
  objectKey: string,
  buffer: Buffer,
  mimeType: string,
): Promise<boolean> {
  // 只给项目管理自己的两轨文件写副本（键的白名单在 attachment-key.util，不放进本模块——
  // 多份 spec 把本模块整体桩掉，规则放这里会在那些测试里变成 undefined）
  if (!isPmiOwnedAttachmentKey(objectKey)) {
    logger.warn(`[ATTACHMENT_STORE] 不写副本：键不在项目管理的两个前缀内 key=${keyForLog(objectKey)}`);
    return false;
  }
  try {
    await minioClient.putObject(MINIO_BUCKET, objectKey, buffer, buffer.length, {
      'Content-Type': mimeType,
    });
    return true;
  } catch (err) {
    logger.warn(
      `MinIO 副本失败（不阻断）: ${objectKey} — ${(err as Error)?.message ?? err}`,
    );
    return false;
  }
}

/** best-effort 删 MinIO 副本（本地 unlink 由调用方既有逻辑负责）。 */
export async function removeAttachmentCopy(objectKey: string): Promise<void> {
  if (!isPmiOwnedAttachmentKey(objectKey)) {
    // uploads/ 是通用上传的对象（文件记录归上传模块），别的桶内对象更不该由附件键删
    logger.warn(`[ATTACHMENT_STORE] 不删副本：键不在项目管理的两个前缀内 key=${keyForLog(objectKey)}`);
    return;
  }
  try {
    await minioClient.removeObject(MINIO_BUCKET, objectKey);
  } catch (err) {
    logger.debug(
      `MinIO 副本删除失败（best-effort 忽略）: ${objectKey} — ${(err as Error)?.message ?? err}`,
    );
  }
}

/**
 * 删附件的两轨文件（2026-12 审计第 2 处）：本地文件经解析器定位后删，再删对象存储副本。
 * 键不在白名单内时不碰任何文件、只留一条警告——修复前落进来的行要删得掉，项目才归得了档。
 * 任何一步失败都不抛：删除是尽力而为，数据库行由调用方去删。
 */
export async function removeAttachmentFiles(objectKey: string): Promise<void> {
  if (!isAllowedStoredAttachmentKey(objectKey)) {
    logger.warn(`[ATTACHMENT_STORE] 不删文件：键不在白名单内 key=${keyForLog(objectKey)}`);
    return;
  }
  await unlink(resolveLocalAttachmentPath(objectKey)).catch(() => undefined);
  await removeAttachmentCopy(objectKey);
}
