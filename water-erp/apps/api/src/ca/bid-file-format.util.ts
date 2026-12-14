import { BadRequestException } from '@nestjs/common';

const ARCHIVE_EXTENSIONS = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz']);
const BOND_ALLOWED_EXTENSIONS = new Set(['pdf', 'jpg', 'jpeg', 'png']);

/** 剥离双信封密文暂存尾缀（dual-v3 为 .outer，旧轨为 .enc） */
export function stripOuterSuffix(name: string): string {
  const trimmed = name.trim();
  if (/\.outer$/i.test(trimmed)) return trimmed.slice(0, -'.outer'.length);
  if (/\.enc$/i.test(trimmed)) return trimmed.slice(0, -'.enc'.length);
  return trimmed;
}

/** 提取剥离密文尾缀后的真实小写扩展名；无扩展名或仅前导点返回 null */
export function extractFileExtension(name: string): string | null {
  const base = stripOuterSuffix(name);
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return null;
  return base.slice(dot + 1).toLowerCase();
}

/**
 * 新投递密文暂存阶段拒收压缩包（开标期补传窗不调用，避免阻断存量在途项目的原文件重封）。
 */
export function assertStagingFilenameNotArchive(originalName?: string | null): void {
  if (!originalName) return;
  const ext = extractFileExtension(originalName);
  if (ext && ARCHIVE_EXTENSIONS.has(ext)) {
    throw new BadRequestException({
      error: '标书文件不支持压缩包格式，请上传 PDF 文件',
      code: 'BID_ARCHIVE_NOT_ALLOWED',
    });
  }
}

/**
 * dual-v3 新投递按角色校验原始文件名扩展名：
 * - 全部角色拒收压缩包（.zip/.rar/.7z 等）；
 * - 标书主体/投标函仅允许 PDF；
 * - 保证金凭证允许 PDF/JPG/PNG；
 * - 缺原始名或无业务扩展名的测试夹具放行，不破坏既有契约。
 */
export function assertBidRoleFilenameAllowed(role: string, originalName?: string | null): void {
  if (!originalName) return;
  assertStagingFilenameNotArchive(originalName);
  const ext = extractFileExtension(originalName);
  if (!ext) return;
  if (role === 'bond') {
    if (!BOND_ALLOWED_EXTENSIONS.has(ext)) {
      throw new BadRequestException({
        error: '保证金凭证仅支持 PDF、JPG、PNG 格式',
        code: 'BID_FILE_TYPE_NOT_ALLOWED',
      });
    }
    return;
  }
  if (ext !== 'pdf') {
    throw new BadRequestException({
      error: '标书文件仅支持 PDF 格式，请转换为 PDF 后重新上传',
      code: 'BID_FILE_TYPE_NOT_ALLOWED',
    });
  }
}
