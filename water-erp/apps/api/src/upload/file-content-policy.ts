type FileLike = Pick<Express.Multer.File, 'originalname' | 'mimetype' | 'buffer'>;

const EXTENSIONS_BY_MIME: Record<string, readonly string[]> = {
  'application/pdf': ['pdf'],
  'application/msword': ['doc'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/png': ['png'],
};

function hasPrefix(buffer: Buffer, bytes: readonly number[]): boolean {
  return bytes.every((byte, index) => buffer[index] === byte);
}

function hasExpectedMagic(buffer: Buffer, mimeType: string): boolean {
  switch (mimeType) {
    case 'application/pdf':
      return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
    case 'image/jpeg':
      return hasPrefix(buffer, [0xff, 0xd8, 0xff]);
    case 'image/png':
      return hasPrefix(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'application/msword':
      return hasPrefix(buffer, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
      return hasPrefix(buffer, [0x50, 0x4b, 0x03, 0x04])
        && buffer.includes(Buffer.from('[Content_Types].xml'))
        && buffer.includes(Buffer.from('word/'));
    default:
      return false;
  }
}

/** 同时核对用途允许的 MIME、文件扩展名及魔数，避免只改文件名/MIME 伪装业务凭证。 */
export function matchesFileContentPolicy(file: FileLike, allowedMimeTypes: readonly string[]): boolean {
  if (!allowedMimeTypes.includes(file.mimetype)) return false;
  const extension = file.originalname.toLowerCase().split('.').pop() ?? '';
  return Boolean(EXTENSIONS_BY_MIME[file.mimetype]?.includes(extension))
    && hasExpectedMagic(file.buffer, file.mimetype);
}

export const PDF_WORD_IMAGE_MIME_TYPES = [
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'image/jpeg',
  'image/png',
] as const;

export const PDF_IMAGE_MIME_TYPES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
] as const;

export const IMAGE_MIME_TYPES = ['image/jpeg', 'image/png'] as const;

/** 识别得出的十种类型（pdf、四种图片、doc、docx、xls、xlsx、zip） */
export type DetectedMime =
  | 'application/pdf'
  | 'image/png'
  | 'image/jpeg'
  | 'image/gif'
  | 'image/webp'
  | 'application/msword'
  | 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  | 'application/vnd.ms-excel'
  | 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  | 'application/zip';

const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ZIP_MAGICS = ['PK\x03\x04', 'PK\x05\x06', 'PK\x07\x08'];

export function detectMimeByMagic(buffer: Buffer): DetectedMime | null {
  if (buffer.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (hasPrefix(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (hasPrefix(buffer, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(buffer.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (hasPrefix(buffer, OLE2_MAGIC)) {
    return buffer.includes(Buffer.from('Workbook', 'utf16le')) ? 'application/vnd.ms-excel' : 'application/msword';
  }
  if (ZIP_MAGICS.includes(buffer.subarray(0, 4).toString('latin1'))) {
    if (buffer.includes(Buffer.from('[Content_Types].xml'))) {
      if (buffer.includes(Buffer.from('word/'))) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      if (buffer.includes(Buffer.from('xl/'))) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    }
    return 'application/zip';
  }
  return null;
}

const EXTENSION_BY_MIME: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/zip': 'zip',
};

export function extensionForMime(mime: string): string | null {
  return EXTENSION_BY_MIME[mime] ?? null;
}

/**
 * 可以在页面里内联显示的类型：PDF 与四种图片。
 * 只认按文件头识别出的结果（detectMimeByMagic 的返回值）——库里的 mimeType 是上传时的自报，不作数。
 */
export const INLINE_ATTACHMENT_MIME_TYPES: ReadonlySet<string> = new Set<DetectedMime>([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

export function isInlineAttachmentMime(mime: string): boolean {
  return INLINE_ATTACHMENT_MIME_TYPES.has(mime);
}
