const pdfParseMock = jest.fn();
jest.mock('pdf-parse', () => pdfParseMock);

import { DocumentParserService } from './document-parser.service';
import { OCR_UNLIMITED_PAGES, OcrService } from '../../local-ai/ocr.service';
import { OCR_SOURCES } from '../../local-ai/ocr-sources';

function mkParser() {
  const ocr = {
    isAvailable: jest.fn().mockResolvedValue(true),
    ocrPdf: jest.fn().mockResolvedValue({
      text: 'OCR 正文'.repeat(60),
      pageCount: 100,
      processedPages: 100,
    }),
    ocrImage: jest.fn().mockResolvedValue({
      text: '图文字',
      pageCount: 1,
      processedPages: 1,
    }),
  } as unknown as OcrService;
  return { parser: new DocumentParserService(ocr), ocr };
}

describe('DocumentParserService 来源与文件名透传（2026-12-11 日志可读性）', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    pdfParseMock.mockResolvedValue({ text: '稀', numpages: 100 });
  });

  it('parse 带来源：第 4 参是 engine 选项、source 与文件名', async () => {
    const { parser, ocr } = mkParser();
    await parser.parse(Buffer.from('scan'), 'application/pdf', '扫描件.pdf', undefined, {
      strictOcr: true,
      engine: 'local',
      source: OCR_SOURCES.knowledgeParse,
    });
    expect(ocr.ocrPdf).toHaveBeenCalledWith(expect.any(Buffer), OCR_UNLIMITED_PAGES, undefined, {
      engine: 'local',
      source: '知识库解析',
      docName: '扫描件.pdf',
    });
  });

  it('只带来源时没有 engine 键', async () => {
    const { parser, ocr } = mkParser();
    await parser.parse(Buffer.from('scan'), 'application/pdf', '扫描件.pdf', undefined, {
      source: OCR_SOURCES.tenderReview,
    });
    expect(ocr.ocrPdf).toHaveBeenCalledWith(expect.any(Buffer), OCR_UNLIMITED_PAGES, undefined, {
      source: '采购文件审查',
      docName: '扫描件.pdf',
    });
  });

  it('parseWithOcr 透传', async () => {
    const { parser, ocr } = mkParser();
    await parser.parseWithOcr(Buffer.from('scan'), 'application/pdf', '扫描件.pdf', undefined, {
      source: OCR_SOURCES.pmiAttachment,
    });
    expect(ocr.ocrPdf).toHaveBeenCalledWith(expect.any(Buffer), OCR_UNLIMITED_PAGES, undefined, {
      source: '项目附件解析',
      docName: '扫描件.pdf',
    });
  });

  it('图片：ocrImage 第 4 参带来源与文件名；不带时仍是三个实参', async () => {
    const { parser, ocr } = mkParser();
    await parser.parse(Buffer.from('png'), 'image/png', 'a.png', undefined, {
      source: OCR_SOURCES.expertIntake,
    });
    expect(ocr.ocrImage).toHaveBeenCalledWith(expect.any(Buffer), 'image/png', 'a.png', {
      source: '专家证件识别录入',
      docName: 'a.png',
    });

    (ocr.ocrImage as jest.Mock).mockClear();
    await parser.parse(Buffer.from('png'), 'image/png', 'a.png');
    expect(ocr.ocrImage).toHaveBeenCalledWith(expect.any(Buffer), 'image/png', 'a.png');
  });

  it('乱码恢复那一路也带', async () => {
    pdfParseMock.mockResolvedValueOnce({ text: 'A'.repeat(500) + '�', numpages: 5 });
    const { parser, ocr } = mkParser();
    await parser.parse(Buffer.from('garbled'), 'application/pdf', 'g.pdf', undefined, {
      source: OCR_SOURCES.historyImport,
    });
    expect(ocr.ocrPdf).toHaveBeenCalledWith(expect.any(Buffer), OCR_UNLIMITED_PAGES, undefined, {
      source: '历史项目导入',
      docName: 'g.pdf',
    });
  });
});
