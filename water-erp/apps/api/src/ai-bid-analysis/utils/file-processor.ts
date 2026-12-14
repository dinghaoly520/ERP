// Shared file→text helper used by controller, TenderProcessor, and BidderProcessor
import * as mammoth from 'mammoth';
import { execFile } from 'node:child_process';
import { TenderPage } from '../types';
import { OCR_UNLIMITED_PAGES, OcrLogLabel, OcrService } from '../../local-ai/ocr.service';

/** 文字层不足这么多字的页视为稀疏页（多半是扫描页，或只有页码、水印），交给识别服务补 */
export const SPARSE_PAGE_MIN_CHARS = 100;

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
  const ext = fileName?.toLowerCase().split('.').pop();

  // 纯文本类（txt/md/csv）— 直接按 UTF-8 读取，无需 OCR
  if (ext === 'txt' || ext === 'md' || ext === 'csv') {
    const text = buffer.toString('utf8');
    return { text, pages: [{ page: 1, text }], pageCount: 1 };
  }

  // DOCX — extract text directly (no OCR needed)。注意 mammoth 仅支持 docx，旧二进制 .doc 会抛错由调用方捕获。
  if (ext === 'docx') {
    const result = await mammoth.extractRawText({ buffer });
    return {
      text: result.value,
      pages: [{ page: 1, text: result.value }],
      pageCount: 1,
    };
  }

  // PDF（数字版）— 优先 pdftotext 提文本层，秒级返回；文本层缺失才 fallback OCR
  if (ext === 'pdf') {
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
  if (ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'bmp' || ext === 'webp' || ext === 'gif') {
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
