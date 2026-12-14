// Shared file→text helper used by controller, TenderProcessor, and BidderProcessor
import * as mammoth from 'mammoth';
import { execFile } from 'node:child_process';
import { TenderPage } from '../types';
import { OCR_UNLIMITED_PAGES, OcrLogLabel, OcrService } from '../../local-ai/ocr.service';

/** 文字层不足这么多字的页视为稀疏页（多半是扫描页，或只有页码、水印），交给识别服务补 */
export const SPARSE_PAGE_MIN_CHARS = 100;

/** 确定性格式不支持错误（压缩包、改后缀假 PDF、旧版二进制 Word 等）：不触发 OCR 且不消耗队列重试 */
export class UnsupportedBidFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedBidFormatError';
  }
}

const UNSUPPORTED_ARCHIVE_EXTS = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'bmp', 'webp', 'gif']);
const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
const PDF_HEADER_SCAN_BYTES = 1024;

function hasBytes(buf: Buffer, sig: number[]): boolean {
  if (buf.length < sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (buf[i] !== sig[i]) return false;
  }
  return true;
}

/** ISO 32000 允许 %PDF- 出现在文件前 1024 字节内（兼容 BOM/前导空行） */
function isPdfBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, PDF_HEADER_SCAN_BYTES) - PDF_SIGNATURE.length;
  for (let offset = 0; offset <= limit; offset++) {
    let matched = true;
    for (let i = 0; i < PDF_SIGNATURE.length; i++) {
      if (buf[offset + i] !== PDF_SIGNATURE[i]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

/** 剥离可能残留的双信封密文尾缀（.outer / .enc，大小写不敏感）后再提取业务扩展名 */
function extractEffectiveExtension(fileName?: string): string | undefined {
  if (!fileName) return undefined;
  let normalized = fileName.trim();
  if (/\.outer$/i.test(normalized)) {
    normalized = normalized.slice(0, -'.outer'.length);
  } else if (/\.enc$/i.test(normalized)) {
    normalized = normalized.slice(0, -'.enc'.length);
  }
  const dot = normalized.lastIndexOf('.');
  if (dot <= 0 || dot === normalized.length - 1) return undefined;
  return normalized.slice(dot + 1).toLowerCase();
}

/**
 * 识别压缩包与旧版二进制 Word（扩展名 + 魔数双判）。
 * 必须在合法 `.docx`（其底层同为 PK 头）分支之后调用，避免误杀 DOCX 采购文件/附件。
 */
function detectUnsupportedFormatReason(buffer: Buffer, ext?: string): string | null {
  if (ext && UNSUPPORTED_ARCHIVE_EXTS.has(ext)) {
    return '该文件为压缩包格式，暂不支持自动解析，请查阅原始文件';
  }
  if (ext === 'doc' || hasBytes(buffer, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    return '该文件为旧版 Word 格式，暂不支持自动解析，请转换为 PDF 或查阅原始文件';
  }
  const isZipMagic =
    hasBytes(buffer, [0x50, 0x4b, 0x03, 0x04]) ||
    hasBytes(buffer, [0x50, 0x4b, 0x05, 0x06]) ||
    hasBytes(buffer, [0x50, 0x4b, 0x07, 0x08]);
  const isRarMagic = hasBytes(buffer, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]);
  const is7zMagic = hasBytes(buffer, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]);
  const isGzipMagic = hasBytes(buffer, [0x1f, 0x8b]);
  if (isZipMagic || isRarMagic || is7zMagic || isGzipMagic) {
    return '该文件为压缩包格式，暂不支持自动解析，请查阅原始文件';
  }
  return null;
}

/** 去掉空白后不足 SPARSE_PAGE_MIN_CHARS 字 */
export function isSparsePage(text: string): boolean {
  return text.replace(/\s+/g, '').length < SPARSE_PAGE_MIN_CHARS;
}

/**
 * 把 pdftotext 给出的整份文字层按换页符切成页。每页去首尾空白；只丢末尾的空段，
 * 中间的空页（扫描页）保留，页码才对得上文件里的实际页码。无换页符或全空 → 单页。
 */
export function splitTextLayerToPages(text: string): TenderPage[] {
  const parts = text
    .split('\f')
    .map((p) => p.trim())
    .filter((p, i, all) => p !== '' || all.slice(i + 1).some((later) => later !== ''));
  if (parts.every((p) => p === '')) return [{ page: 1, text: '' }];
  return parts.map((text, i) => ({ page: i + 1, text }));
}

/**
 * 把稀疏页换成识别服务的结果：整份文件交给识别服务走一遍（它逐页分流，数字页不做识别），
 * 只采用稀疏页里识别出非空白文字的那些，其余页原样保留。识别服务出错原样上抛——
 * 混排文件退回「只有文字层」等于悄悄丢页。
 */
export async function fillSparsePages(
  ocrService: OcrService,
  buffer: Buffer,
  pages: TenderPage[],
  maxPages: number,
  opts?: OcrLogLabel,
): Promise<TenderPage[]> {
  const ocrResult = opts
    ? await ocrService.ocrPdf(buffer, maxPages, undefined, opts)
    : await ocrService.ocrPdf(buffer, maxPages);
  const byPage = new Map((ocrResult.pages ?? []).map((p) => [p.page, p]));
  return pages.map((p) => {
    if (!isSparsePage(p.text)) return p;
    const ocrPage = byPage.get(p.page);
    const ocrText = (ocrPage?.text ?? '').trim();
    if (!ocrText) return p;
    return {
      page: p.page,
      text: ocrText,
      ...(ocrPage?.engine ? { engine: ocrPage.engine } : {}),
      ...(ocrPage?.remediation ? { remediation: ocrPage.remediation } : {}),
      ...(ocrPage?.attention ? { attention: true } : {}),
    };
  });
}

/**
 * 尝试用异步 pdftotext 从 PDF 文本层提取文字（数字 PDF 秒级，比逐页 RapidOCR 快几个量级；
 * 异步 execFile 不阻塞 API/Worker 事件循环，避免 BullMQ 并发作业失锁或心跳卡死）。
 * 文本层过少（扫描件/纯图像 PDF）或工具不可用/超时时返回 null，由调用方 fallback 到 OCR。
 */
function tryPdfTextLayer(buffer: Buffer): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: string | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    try {
      const child = execFile(
        'pdftotext',
        ['-layout', '-', '-'],
        {
          encoding: 'buffer',
          maxBuffer: 32 * 1024 * 1024,
          timeout: 180_000, // 加密/损坏 PDF 交 poppler 可能卡死，限时强杀并降级 OCR（500MB/800页大件 60s 不够）
          killSignal: 'SIGKILL',
        },
        (err, stdout) => {
          if (err) {
            console.warn('[file-processor] pdftotext 不可用或超时，降级 OCR（性能显著下降）:', err.message);
            finish(null);
            return;
          }
          const text = Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout ?? '');
          finish(text && text.trim().length > 500 ? text : null);
        },
      );
      if (child?.stdin) {
        // 子进程对损坏/非 PDF 早退时写入 stdin 会触发 EPIPE，必须吞掉防止进程未捕获崩溃
        child.stdin.on('error', () => {});
        child.stdin.end(buffer);
      }
    } catch (e) {
      console.warn('[file-processor] pdftotext 不可用或超时，降级 OCR（性能显著下降）:', (e as Error).message);
      finish(null);
    }
  });
}

export async function processFile(
  ocrService: OcrService,
  buffer: Buffer,
  fileName?: string,
  maxPages = OCR_UNLIMITED_PAGES,
  opts?: OcrLogLabel,
) {
  const ext = extractEffectiveExtension(fileName);

  // 纯文本类（txt/md/csv）— 直接按 UTF-8 读取，无需 OCR
  if (ext === 'txt' || ext === 'md' || ext === 'csv') {
    const text = buffer.toString('utf8');
    return { text, pages: [{ page: 1, text }], pageCount: 1 };
  }

  // DOCX — extract text directly (no OCR needed)。注意 mammoth 仅支持 docx，且必须早于 PK 魔数检查（DOCX 底层同为 PK 头）。
  if (ext === 'docx') {
    const result = await mammoth.extractRawText({ buffer });
    return {
      text: result.value,
      pages: [{ page: 1, text: result.value }],
      pageCount: 1,
    };
  }

  // 压缩包与旧版二进制 Word（扩展名 + 魔数双判，拦截存量压缩包或改后缀假 PDF，避免盲送 pdftotext/OCR）
  const unsupportedReason = detectUnsupportedFormatReason(buffer, ext);
  if (unsupportedReason) {
    throw new UnsupportedBidFormatError(unsupportedReason);
  }

  // PDF（数字版）— 优先 pdftotext 提文本层，秒级返回；兼容存量 technical.plain / 无扩展名 PDF（按魔数兜底），文本层缺失才 fallback OCR
  const isImageExt = !!(ext && IMAGE_EXTS.has(ext));
  if (ext === 'pdf' || (!isImageExt && isPdfBuffer(buffer))) {
    const textLayer = await tryPdfTextLayer(buffer);
    if (textLayer) {
      // 文字层按页切开，pages 是唯一真源（text 由它拼出）。夹着扫描页（封面、盖章页）时，
      // 这些页的文字层不足 100 字——交给识别服务只补这几页；此前整页丢失且没有任何提示。
      let pages = splitTextLayerToPages(textLayer);
      if (pages.some((p) => isSparsePage(p.text))) {
        pages = opts
          ? await fillSparsePages(ocrService, buffer, pages, maxPages, opts)
          : await fillSparsePages(ocrService, buffer, pages, maxPages);
      }
      return {
        text: pages.map((p) => p.text).join('\n\n'),
        pages,
        pageCount: pages.length,
      };
    }
  }

  // 图片（盖章照片等，2026-09-26 正式文件不限类型）— 走 ocrImage 分支（与 FE 预览类型集对齐，含 gif）
  if (isImageExt) {
    const ocrResult = opts
      ? await ocrService.ocrImage(buffer, '', fileName ?? 'image.png', opts)
      : await ocrService.ocrImage(buffer, '', fileName ?? 'image.png');
    return {
      text: ocrResult.text,
      pages: [{ page: 1, text: ocrResult.text }],
      pageCount: ocrResult.pageCount ?? 1,
    };
  }

  // PDF（扫描件）/ images — use RapidOCR via OCR service
  const ocrResult = opts
    ? await ocrService.ocrPdf(buffer, maxPages, undefined, opts)
    : await ocrService.ocrPdf(buffer, maxPages);
  return {
    text: ocrResult.text,
    pages: ocrResult.pages?.length
      ? ocrResult.pages
      : [{ page: 1, text: ocrResult.text }],
    pageCount: ocrResult.pageCount,
  };
}
