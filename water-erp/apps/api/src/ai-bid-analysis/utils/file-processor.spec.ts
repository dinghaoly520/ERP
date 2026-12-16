// apps/api/src/ai-bid-analysis/utils/file-processor.spec.ts
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { OCR_UNLIMITED_PAGES, OcrService } from '../../local-ai/ocr.service';
import {
  SPARSE_PAGE_MIN_CHARS,
  UnsupportedBidFormatError,
  fillSparsePages,
  isSparsePage,
  processFile,
  splitTextLayerToPages,
} from './file-processor';

jest.mock('node:child_process', () => ({ execFile: jest.fn() }));
const makeMockChild = () => {
  const stdin = Object.assign(new EventEmitter(), {
    end: jest.fn(),
  });
  return { stdin };
};
const layer = (text: string) => {
  const child = makeMockChild();
  (execFile as unknown as jest.Mock).mockImplementation(
    (_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: Buffer) => void) => {
      queueMicrotask(() => cb(null, Buffer.from(text)));
      return child;
    },
  );
  return child;
};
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

describe('processFile：异步 pdftotext 不阻塞事件循环且容错 EPIPE/超时', () => {
  it('pdftotext 异步执行期间事件循环定时器照常触发，并通过 stdin 写入原 PDF 与配置 SIGKILL', async () => {
    const pdfBuf = Buffer.from('%PDF-1.7\nbody');
    const child = makeMockChild();
    let capturedOpts: Record<string, unknown> | undefined;
    let timerFiredWhilePending = false;

    (execFile as unknown as jest.Mock).mockImplementation(
      (cmd: string, args: string[], opts: Record<string, unknown>, cb: (err: Error | null, stdout: Buffer) => void) => {
        expect(cmd).toBe('pdftotext');
        expect(args).toEqual(['-layout', '-', '-']);
        capturedOpts = opts;
        setTimeout(() => {
          cb(null, Buffer.from(`${para}\f${para}\f`));
        }, 30);
        return child;
      },
    );

    const pending = processFile(ocrStub([]), pdfBuf, 'tender.pdf');
    await new Promise<void>((resolve) => {
      setTimeout(() => {
        timerFiredWhilePending = true;
        resolve();
      }, 5);
    });
    const res = await pending;

    expect(timerFiredWhilePending).toBe(true);
    expect(child.stdin.end).toHaveBeenCalledWith(pdfBuf);
    expect(capturedOpts).toMatchObject({
      encoding: 'buffer',
      maxBuffer: 32 * 1024 * 1024,
      timeout: 180_000,
      killSignal: 'SIGKILL',
    });
    expect(res.pageCount).toBe(2);
  });

  it('pdftotext 早退触发 child.stdin EPIPE 时不抛未捕获异常并平滑降级 OCR', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const child = makeMockChild();
      child.stdin.end.mockImplementation(() => {
        const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        child.stdin.emit('error', epipe);
      });
      (execFile as unknown as jest.Mock).mockImplementation(
        (_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: Buffer) => void) => {
          queueMicrotask(() => cb(new Error('pdftotext exited 1'), Buffer.alloc(0)));
          return child;
        },
      );

      const ocr = {
        ocrPdf: jest.fn().mockResolvedValue({
          text: '降级 OCR 文字',
          pageCount: 1,
          processedPages: 1,
          pages: [{ page: 1, text: '降级 OCR 文字' }],
        }),
      } as unknown as OcrService;
      const res = await processFile(ocr, Buffer.from('%PDF-corrupt'), 'bad.pdf');
      expect(child.stdin.end).toHaveBeenCalledTimes(1);
      expect(ocr.ocrPdf).toHaveBeenCalledTimes(1);
      expect(res.text).toBe('降级 OCR 文字');
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('processFile：压缩包与非支持格式按扩展名+魔数明确拒绝（不误杀合法 DOCX）', () => {
  it.each([
    ['标书.zip', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])],
    ['标书.rar', Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00])],
    ['标书.7z', Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])],
    // 改后缀伪装成 .pdf 的压缩包（魔数仍拦截）
    ['假标书.pdf', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])],
    ['假标书2.pdf', Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00])],
    // 旧版 .doc（OLE2 魔数）
    ['旧版标书.doc', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])],
  ])('输入 %s → 抛出 UnsupportedBidFormatError 且不触发 OCR / pdftotext', async (name, buf) => {
    (execFile as unknown as jest.Mock).mockClear();
    const ocr = ocrStub([]);
    await expect(processFile(ocr, buf, name)).rejects.toBeInstanceOf(UnsupportedBidFormatError);
    expect(ocr.ocrPdf).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
  });

  it('合法 .docx（底层同为 PK 头）走 mammoth 分支，不会被 PK 压缩包魔数误杀', async () => {
    const ocr = ocrStub([]);
    // 虽为假字节让 mammoth 抛解析错，但绝不能是 UnsupportedBidFormatError
    await expect(
      processFile(ocr, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]), '采购文件.docx'),
    ).rejects.not.toBeInstanceOf(UnsupportedBidFormatError);
    expect(ocr.ocrPdf).not.toHaveBeenCalled();
  });

  it.each([
    ['technical.plain', Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n')],
    ['技术标', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(' '.repeat(64)), Buffer.from('%PDF-1.4\n')])],
    ['技术标.PDF.OUTER', Buffer.from('%PDF-1.7\n')],
  ])('R-1：存量 %s 承载真实 PDF 时仍走 pdftotext 快速路径，不退化整份走 OCR', async (name, pdfBuf) => {
    const longText = '水电工程技术标正文内容'.repeat(80);
    (execFile as unknown as jest.Mock).mockClear();
    (execFile as unknown as jest.Mock).mockImplementation(
      (_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: Buffer) => void) => {
        queueMicrotask(() => cb(null, Buffer.from(longText, 'utf8')));
        return makeMockChild();
      },
    );
    const ocr = ocrStub([]);
    const res = await processFile(ocr, pdfBuf, name);
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(ocr.ocrPdf).not.toHaveBeenCalled();
    expect(res.text).toBe(longText);
  });

  it('R-1：带大写 .OUTER 尾缀的压缩包名（旧件.ZIP.OUTER）仍按压缩包拦截', async () => {
    const ocr = ocrStub([]);
    await expect(
      processFile(ocr, Buffer.from('not-even-pk-bytes'), '旧件.ZIP.OUTER'),
    ).rejects.toBeInstanceOf(UnsupportedBidFormatError);
    expect(ocr.ocrPdf).not.toHaveBeenCalled();
  });
});
