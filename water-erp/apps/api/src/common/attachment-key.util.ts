/**
 * PMI 附件键的形态校验（2026-11-24 审计第 1 处，封 P1-2 后半）。
 *
 * 纯函数、零存储依赖。规则要被三处共用：DTO 的声明式校验、「引用采购文件」的服务层闸、
 * 存储工具。它不能放进 attachment-object-store——那个模块在不少测试里被整体桩成
 * 只剩读写函数的假模块，规则放在那里会在那些测试里变成 undefined（DTO 校验静默失效）。
 */
import { BadRequestException, HttpException, Logger } from '@nestjs/common';
import { resolve, sep } from 'node:path';

/** 「引用采购文件」唯一合法的源：PMI 阶段附件键（project-management/<时间戳>-<前缀>-<文件名>） */
export const PMI_ATTACHMENT_KEY_PREFIX = 'project-management/';

/**
 * 能落到 uploads/ 目录下（本地不在时回退对象存储）的附件键只有这三个前缀（2026-12 审计第 2 处）：
 * 阶段附件与解析入口的主轨、招标文件修订版本、非招标成交登记挂进来的通用上传件。
 */
export const STORED_ATTACHMENT_KEY_PREFIXES: readonly string[] = [
  'project-management/',
  'tender-doc-versions/',
  'uploads/',
];

/**
 * 项目管理自己写的两轨文件：对象存储的写副本、删副本只对它们生效。
 * uploads/ 是通用上传的对象（文件记录归上传模块），项目管理只读不删。
 */
export const PMI_OWNED_ATTACHMENT_KEY_PREFIXES: readonly string[] = [
  'project-management/',
  'tender-doc-versions/',
];

/** 附件键字符集：字母数字/中文开头，仅 [A-Za-z0-9一-龥/_\-.%]（% 兼容历史 URL 编码键）——拒绝对路径、空格、控制字符、反斜杠 */
export const ATTACHMENT_KEY_CHARSET_RE = /^[A-Za-z0-9一-龥][A-Za-z0-9一-龥/_\-.%]*$/;

const ATTACHMENT_KEY_MAX_LENGTH = 512;

const logger = new Logger('attachment-key.util');

/** 键的形态是否安全：字符串、长度 1..512、字符集合法、没有等于 ".." 的路径段 */
export function isSafeAttachmentKey(objectKey: unknown): objectKey is string {
  if (typeof objectKey !== 'string') return false;
  if (objectKey.length === 0 || objectKey.length > ATTACHMENT_KEY_MAX_LENGTH) return false;
  if (!ATTACHMENT_KEY_CHARSET_RE.test(objectKey)) return false;
  return !objectKey.split('/').includes('..');
}

/**
 * 「引用采购文件」源键闸：源键只认 PMI 阶段附件。
 * 发布链路的调用点会吞掉异常只留日志，所以拒绝前打一条带业务码的警告——那是拒绝发生时唯一的可见痕迹。
 */
export function assertPmiAttachmentSourceKey(objectKey: string): void {
  let code: 'FORBIDDEN_SOURCE_KEY' | 'INVALID_OBJECT_KEY';
  if (typeof objectKey !== 'string' || !objectKey.startsWith(PMI_ATTACHMENT_KEY_PREFIX)) {
    code = 'FORBIDDEN_SOURCE_KEY';
  } else if (!isSafeAttachmentKey(objectKey)) {
    code = 'INVALID_OBJECT_KEY';
  } else {
    return;
  }
  // 键是攻击者可控的：经 JSON.stringify 再截断，换行之类的控制字符破坏不了日志
  logger.warn(`[PMI_SOURCE_KEY] 拒绝引用：code=${code} key=${JSON.stringify(objectKey).slice(0, 120)}`);
  if (code === 'FORBIDDEN_SOURCE_KEY') {
    throw new BadRequestException({
      error: '只能引用项目阶段附件里已有的文件',
      code,
    });
  }
  throw new BadRequestException({ error: '非法附件键（路径越界或含非法字符）', code });
}

const hasAnyPrefix = (objectKey: string, prefixes: readonly string[]): boolean =>
  prefixes.some((prefix) => objectKey.startsWith(prefix));

/** 键能否落到 uploads/ 目录下或回退对象存储：形态安全，且以三个白名单前缀之一开头 */
export function isAllowedStoredAttachmentKey(objectKey: unknown): objectKey is string {
  return isSafeAttachmentKey(objectKey) && hasAnyPrefix(objectKey, STORED_ATTACHMENT_KEY_PREFIXES);
}

/** 键是否属于项目管理自己写的两轨文件（对象存储的写副本、删副本只认它） */
export function isPmiOwnedAttachmentKey(objectKey: unknown): objectKey is string {
  return isSafeAttachmentKey(objectKey) && hasAnyPrefix(objectKey, PMI_OWNED_ATTACHMENT_KEY_PREFIXES);
}

/** 路径是否落在目录之内（不含目录本身）；两边都先取绝对路径再比 */
export function isPathInside(baseDir: string, candidate: string): boolean {
  const root = resolve(baseDir);
  const absolute = resolve(candidate);
  return absolute.startsWith(root + sep);
}

/**
 * 由附件键得到本地落盘路径的唯一入口（2026-12 审计第 2 处）。
 *
 * **凡是由 `Attachment.objectKey`（或修订版本键）得到本地路径的代码只许调它**，不再手写
 * `resolve(process.cwd(), 'uploads', …)`——键曾经由客户端自报，手写的拼接读得到、删得到上传目录之外
 * 的任意文件。键不在三个白名单前缀内、形态不安全、或拼出来落在 uploads/ 之外，一律 400。
 */
export function resolveLocalAttachmentPath(objectKey: string): string {
  if (!isAllowedStoredAttachmentKey(objectKey)) {
    throw new BadRequestException({ error: '非法附件键（路径越界或含非法字符）', code: 'INVALID_OBJECT_KEY' });
  }
  const uploadsRoot = resolve(process.cwd(), 'uploads');
  const localPath = resolve(uploadsRoot, objectKey);
  if (!isPathInside(uploadsRoot, localPath)) {
    throw new BadRequestException({ error: '非法附件键（路径越界或含非法字符）', code: 'INVALID_OBJECT_KEY' });
  }
  return localPath;
}

/**
 * 是不是「附件键不合规」的那个 400（resolveLocalAttachmentPath 抛的）。
 * 调用方要把这种存量行跳过、别的错照抛时用它认——按状态码加业务码判，不看报错文字。
 */
export function isInvalidAttachmentKeyError(error: unknown): boolean {
  if (!(error instanceof HttpException) || error.getStatus() !== 400) return false;
  const response: unknown = error.getResponse();
  return typeof response === 'object' && response !== null && (response as { code?: unknown }).code === 'INVALID_OBJECT_KEY';
}
