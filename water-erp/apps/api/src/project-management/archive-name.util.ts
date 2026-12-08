/**
 * 归档路径清洗（审计第 2 处：封 N5-1 归档目录名与目的文件名、N5-3 取件拼附件名、N15-1 归档包条目名）。
 * 纯函数、零依赖。写入侧（generateArchiveFiles）与读取侧（归档详情、取件）共用同一套名字——
 * 改这里的规则，两边一起变；存量归档按原标题落盘，读取侧靠候选名单兼容。
 */

export const ARCHIVE_NAME_MAX_LENGTH = 120;

/** 项目编号也没有时的目录名 */
const UNNAMED_PROJECT_DIR = '未命名项目';
/** 清洗后为空的文件名 */
const FALLBACK_FILE_NAME = 'attachment.bin';
/** 算作扩展名的最长长度（最后一个点之后的字符数） */
const MAX_EXTENSION_LENGTH = 16;

/** 路径分隔符与控制字符：进不了目录名与文件名 */
const isForbiddenChar = (ch: string): boolean =>
  ch === '/' || ch === '\\' || ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f;

const stripForbiddenChars = (value: string): string => Array.from(value).filter((ch) => !isForbiddenChar(ch)).join('');

/** 首尾的点与空白 */
const trimDotsAndSpaces = (value: string): string => value.replace(/^[\s.]+/, '').replace(/[\s.]+$/, '');

/** 单个目录项：非空、不是 . 或 ..、不含分隔符与控制字符 */
const isSingleDirEntry = (value: string): boolean =>
  value.length > 0 && value !== '.' && value !== '..' && !Array.from(value).some(isForbiddenChar);

/** 限长：超过上限时截到上限；末尾是扩展名就留着扩展名、只截前面 */
function limitLength(value: string): string {
  if (value.length <= ARCHIVE_NAME_MAX_LENGTH) return value;
  const lastDot = value.lastIndexOf('.');
  const extensionLength = lastDot >= 0 ? value.length - lastDot : 0;
  if (extensionLength > 0 && extensionLength - 1 <= MAX_EXTENSION_LENGTH) {
    const stem = value.slice(0, lastDot).slice(0, ARCHIVE_NAME_MAX_LENGTH - extensionLength).replace(/[\s.]+$/, '');
    return `${stem}${value.slice(lastDot)}`;
  }
  return value.slice(0, ARCHIVE_NAME_MAX_LENGTH).replace(/[\s.]+$/, '');
}

/** 清洗后为空串表示这个名字整个是由分隔符、点、空白组成的 */
function clean(value: string): string {
  const cleaned = trimDotsAndSpaces(stripForbiddenChars(value));
  if (!cleaned || cleaned === '.' || cleaned === '..') return '';
  return limitLength(cleaned);
}

/**
 * 归档目录名：清洗后为空回退项目编号，编号也没有用「未命名项目」。
 * 项目编号同样过一遍清洗——它也会成为目录名。
 */
export function safeDirSegment(title: string, fallback: string): string {
  return clean(title) || clean(fallback) || UNNAMED_PROJECT_DIR;
}

/** 归档文件名：取最后一段再清洗，清洗后为空用 attachment.bin */
export function safeFileName(name: string): string {
  const lastSegment = name.split(/[\\/]/).pop() ?? '';
  return clean(lastSegment) || FALLBACK_FILE_NAME;
}

/**
 * 读侧候选目录名：清洗后的在前；原标题只有在落不出归档月份目录时才入选（去重）。
 * 存量归档按原标题落盘——带 / 的标题落在嵌套目录里，所以原标题按 / 切开后每一段都得是单个目录项。
 */
export function archiveDirCandidates(title: string, fallback: string): string[] {
  const candidates = [safeDirSegment(title, fallback)];
  if (title.split('/').every(isSingleDirEntry) && !candidates.includes(title)) candidates.push(title);
  return candidates;
}

/** 读侧候选文件名：清洗后的在前；原名只有在是单个目录项时才入选（去重） */
export function archiveFileCandidates(fileName: string): string[] {
  const candidates = [safeFileName(fileName)];
  if (isSingleDirEntry(fileName) && !candidates.includes(fileName)) candidates.push(fileName);
  return candidates;
}

/** 归档包卷内「项目管理」阶段附件的条目名：两位序号 + 清洗后的附件名 */
export function pmiAttachmentEntryName(seq: number, fileName: string): string {
  return `${String(seq).padStart(2, '0')}_${safeFileName(fileName)}`;
}
