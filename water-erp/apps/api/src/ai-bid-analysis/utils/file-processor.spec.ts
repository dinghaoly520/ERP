// apps/api/src/ai-bid-analysis/utils/file-processor.spec.ts
import { execFileSync } from 'node:child_process';
import { OCR_UNLIMITED_PAGES, OcrService } from '../../local-ai/ocr.service';
import {
  SPARSE_PAGE_MIN_CHARS,
  fillSparsePages,
  isSparsePage,
  processFile,
  splitTextLayerToPages,
} from './file-processor';

jest.mock('node:child_process', () => ({ execFileSync: jest.fn() }));
const layer = (text: string) => (execFileSync as jest.Mock).mockReturnValue(Buffer.from(text));
const para = '字'.repeat(300); // 一页正文，远超 100 字
const ocrStub = (pages: Array<{ page: number; text: string }>) =>
  ({
    ocrPdf: jest.fn().mockResolvedValue({
      text: '',
      pageCount: pages.length,
      processedPages: pages.length,
      pages,
    }),
  }) as unknown as OcrService;

describe('splitTextLayerToPages', () => {
  it('按 \\f 切页且页码连续', () => {
    expect(splitTextLayerToPages('第一页\f第二页\f第三页')).toEqual([
      { page: 1, text: '第一页' },
      { page: 2, text: '第二页' },
      { page: 3, text: '第三页' },
    ]);
  });
  it('无 \\f 退化为单页', () => {
    expect(splitTextLayerToPages('全文')).toEqual([{ page: 1, text: '全文' }]);
  });
  it('末尾 \\f 不产生空页', () => {
    expect(splitTextLayerToPages('a\fb\f')).toEqual([
      { page: 1, text: 'a' },
      { page: 2, text: 'b' },
    ]);
  });
  it('中间空页保留、页码不错位（混排 PDF 的扫描页）', () => {
    expect(splitTextLayerToPages('a\f\fb')).toEqual([
      { page: 1, text: 'a' },
      { page: 2, text: '' },
      { page: 3, text: 'b' },
    ]);
  });
  it('空串给单页空文', () => {
    expect(splitTextLayerToPages('')).toEqual([{ page: 1, text: '' }]);
  });
  it('每页去掉首尾空白，页内换行保留', () => {
    expect(splitTextLayerToPages('  第一行\n第二行  \f\n\n第三行\n')).toEqual([
      { page: 1, text: '第一行\n第二行' },
      { page: 2, text: '第三行' },
    ]);
  });
});

describe('isSparsePage', () => {
  it('稀疏页门槛是 100 字（方案定值）', () => {
    expect(SPARSE_PAGE_MIN_CHARS).toBe(100);
  });
  it('去掉空白后满 100 字不算稀疏', () => {
    expect(isSparsePage('字'.repeat(100))).toBe(false);
  });
  it('去掉空白后不足 100 字算稀疏（排版空格不算字）', () => {
    expect(isSparsePage('字'.repeat(20) + ' '.repeat(300))).toBe(true);
  });
  it('空页算稀疏', () => {
    expect(isSparsePage('')).toBe(true);
  });
});

describe('fillSparsePages', () => {
  it('识别结果是纯空白 → 这一页保留原文本', async () => {
    const ocr = ocrStub([{ page: 1, text: ' \n\t ' }, { page: 2, text: para }]);
    const r = await fillSparsePages(ocr, Buffer.from('pdf'), [{ page: 1, text: '' }, { page: 2, text: para }], OCR_UNLIMITED_PAGES);
    expect(r).toEqual([
      { page: 1, text: '' },
      { page: 2, text: para },
    ]);
  });
  it('识别结果里没有这一页 → 保留原文本', async () => {
    const ocr = ocrStub([{ page: 2, text: para }]);
    const r = await fillSparsePages(ocr, Buffer.from('pdf'), [{ page: 1, text: '原有一行' }, { page: 2, text: para }], OCR_UNLIMITED_PAGES);
    expect(r).toEqual([
      { page: 1, text: '原有一行' },
      { page: 2, text: para },
    ]);
  });
  it('识别出的文字去掉首尾空白后替换稀疏页', async () => {
    const ocr = ocrStub([{ page: 1, text: '\n 识别出的文字 \n' }]);
    const r = await fillSparsePages(ocr, Buffer.from('pdf'), [{ page: 1, text: '原有一行' }], OCR_UNLIMITED_PAGES);
    expect(r).toEqual([{ page: 1, text: '识别出的文字' }]);
  });
  it('稀疏页替换后保留识别服务带回的 engine/remediation/attention', async () => {
    const ocr = ocrStub([
      {
        page: 1,
        text: ' 补救后的文字 ',
        engine: 'local',
        remediation: 'local_multipass',
        attention: true,
      } as any,
      { page: 2, text: '非稀疏页不采纳', engine: 'local', attention: true } as any,
    ]);
    const r = await fillSparsePages(
      ocr,
      Buffer.from('pdf'),
      [
        { page: 1, text: '' },
        { page: 2, text: para },
      ],
      OCR_UNLIMITED_PAGES,
    );
    expect(r).toEqual([
      {
        page: 1,
        text: '补救后的文字',
        engine: 'local',
        remediation: 'local_multipass',
        attention: true,
      },
      { page: 2, text: para },
    ]);
  });
});

describe('processFile：数字版 PDF', () => {
  it('没有稀疏页 → 不调识别服务；text 由各页拼出、pageCount 为页数', async () => {
    layer(`${para}\f${para}\f`);
    const ocr = ocrStub([]);
    const r = await processFile(ocr, Buffer.from('pdf'), 'tender.pdf');
    expect(ocr.ocrPdf).not.toHaveBeenCalled();
    expect(r.pages).toEqual([
      { page: 1, text: para },
      { page: 2, text: para },
    ]);
    expect(r.text).toBe(`${para}\n\n${para}`);
    expect(r.pageCount).toBe(2);
  });
  it('有稀疏页 → 调识别服务，只替换稀疏页，其余页仍用文字层', async () => {
    layer(`${para}\f\f${para}\f`); // 第 2 页文字层为空
    const ocr = ocrStub([
      { page: 1, text: '这一页是数字页，不采用识别服务的版本' },
      { page: 2, text: '识别出的第 2 页' },
      { page: 3, text: '这一页是数字页，不采用识别服务的版本' },
    ]);
    const r = await processFile(ocr, Buffer.from('pdf'), 'tender.pdf');
    expect(ocr.ocrPdf).toHaveBeenCalledWith(expect.any(Buffer), OCR_UNLIMITED_PAGES);
    expect(r.pages).toEqual([
      { page: 1, text: para },
      { page: 2, text: '识别出的第 2 页' },
      { page: 3, text: para },
    ]);
    expect(r.text).toBe([para, '识别出的第 2 页', para].join('\n\n'));
    expect(r.pageCount).toBe(3);
  });
  it('稀疏页识别不出文字（空白页）→ 保留原文本；非稀疏页不采用识别服务的版本', async () => {
    const body = para + para; // 文字层合计要超过 500 字才走数字版快速路径
    layer(`\f${body}\f`);
    const ocr = ocrStub([{ page: 1, text: '' }, { page: 2, text: '这一页是数字页，不采用识别服务的版本' }]);
    const r = await processFile(ocr, Buffer.from('pdf'), 'tender.pdf');
    expect(ocr.ocrPdf).toHaveBeenCalledTimes(1);
    expect(r.pages).toEqual([
      { page: 1, text: '' },
      { page: 2, text: body },
    ]);
    expect(r.pageCount).toBe(2);
  });
  it('识别服务出错 → 原样上抛，不退回只有文字层', async () => {
    layer(`${para}\f\f${para}\f`);
    const err = new Error('识别服务不可用');
    const ocr = { ocrPdf: jest.fn().mockRejectedValue(err) } as unknown as OcrService;
    await expect(processFile(ocr, Buffer.from('pdf'), 'tender.pdf')).rejects.toBe(err);
  });
});

describe('processFile / fillSparsePages 来源与显示名透传（2026-12-11 日志可读性）', () => {
  const opts = { source: 'AI 辅助评标·投标文件', docName: '测试供应商·技术标' };

  it('扫描件：ocrPdf 第 4 参带来源与显示名', async () => {
    layer('');
    const ocr = ocrStub([{ page: 1, text: 'x' }]);
    await processFile(ocr, Buffer.from('pdf'), 'technical.pdf', OCR_UNLIMITED_PAGES, opts);
    expect(ocr.ocrPdf).toHaveBeenCalledWith(expect.any(Buffer), OCR_UNLIMITED_PAGES, undefined, opts);
  });

  it('数字版的稀疏页补识别：fillSparsePages 同样转交', async () => {
    const ocr = ocrStub([{ page: 1, text: '补出的字' }]);
    await fillSparsePages(ocr, Buffer.from('pdf'), [{ page: 1, text: '' }], OCR_UNLIMITED_PAGES, opts);
    expect(ocr.ocrPdf).toHaveBeenCalledWith(expect.any(Buffer), OCR_UNLIMITED_PAGES, undefined, opts);
  });

  it('图片：ocrImage 第 4 参带来源与显示名', async () => {
    const ocr = {
      ocrPdf: jest.fn(),
      ocrImage: jest.fn().mockResolvedValue({ text: '图', pageCount: 1, processedPages: 1 }),
    } as unknown as OcrService;
    await processFile(ocr, Buffer.from('png'), 'a.png', OCR_UNLIMITED_PAGES, opts);
    expect(ocr.ocrImage).toHaveBeenCalledWith(expect.any(Buffer), '', 'a.png', opts);
  });
});
