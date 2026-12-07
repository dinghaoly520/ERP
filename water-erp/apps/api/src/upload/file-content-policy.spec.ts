import { detectMimeByMagic, extensionForMime, isInlineAttachmentMime, matchesFileContentPolicy, PDF_WORD_IMAGE_MIME_TYPES } from './file-content-policy';

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const OLE2 = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const PK = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

/** [期望类型, 文件头样本] */
const SAMPLES: Array<[string, Buffer]> = [
  ['application/pdf', Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF')],
  ['image/png', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('IHDR')])],
  ['image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])],
  ['image/gif', Buffer.from('GIF89a\u0000\u0000')],
  ['image/webp', Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x10, 0x00, 0x00, 0x00]), Buffer.from('WEBPVP8 ')])],
  ['application/msword', Buffer.concat([OLE2, Buffer.alloc(512)])],
  ['application/vnd.ms-excel', Buffer.concat([OLE2, Buffer.from('Workbook', 'utf16le'), Buffer.alloc(16)])],
  [DOCX_MIME, Buffer.concat([PK, Buffer.from('[Content_Types].xml'), Buffer.from('word/document.xml')])],
  [XLSX_MIME, Buffer.concat([PK, Buffer.from('[Content_Types].xml'), Buffer.from('xl/workbook.xml')])],
  ['application/zip', Buffer.concat([PK, Buffer.from('readme.txt')])],
];

describe('detectMimeByMagic（审计第 5 处）', () => {
  it.each(SAMPLES)('识别 %s', (mime, buffer) => {
    expect(detectMimeByMagic(buffer)).toBe(mime);
  });

  it.each([
    ['HTML', Buffer.from('<!DOCTYPE html><html><body><script>alert(1)</script></body></html>')],
    ['SVG', Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ['XML', Buffer.from('<?xml version="1.0"?><root/>')],
    ['纯文本', Buffer.from('采购公告正文')],
    ['CSV', Buffer.from('a,b\n1,2\n')],
    ['空内容', Buffer.alloc(0)],
    ['魔数不满五字节的 %PDF', Buffer.from('%PDF')],
    ['RIFF 但不是 WEBP（WAV 音频）', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE')])],
  ])('%s → null（不能内联的类型一律识别不出）', (_name, buffer) => {
    expect(detectMimeByMagic(buffer)).toBeNull();
  });

  it('只看文件头：同一个样本只给前 4KB 结果不变', () => {
    const docx = Buffer.concat([PK, Buffer.from('[Content_Types].xml'), Buffer.from('word/document.xml'), Buffer.alloc(9000)]);
    expect(detectMimeByMagic(docx.subarray(0, 4096))).toBe(DOCX_MIME);
  });

  it('extensionForMime：清单内给扩展名（jpeg 是 jpg），清单外给 null', () => {
    expect(extensionForMime('application/pdf')).toBe('pdf');
    expect(extensionForMime('image/jpeg')).toBe('jpg');
    expect(extensionForMime(DOCX_MIME)).toBe('docx');
    expect(extensionForMime(XLSX_MIME)).toBe('xlsx');
    expect(extensionForMime('application/vnd.ms-excel')).toBe('xls');
    expect(extensionForMime('text/html')).toBeNull();
    expect(extensionForMime('application/octet-stream')).toBeNull();
  });

  it('合同文件内容闸认的五种类型，识别结果与它一致（两处口径不分叉）', () => {
    const cases: Array<[string, string, Buffer]> = [
      ['a.pdf', 'application/pdf', SAMPLES[0][1]],
      ['a.doc', 'application/msword', SAMPLES[5][1]],
      ['a.docx', DOCX_MIME, SAMPLES[7][1]],
      ['a.jpg', 'image/jpeg', SAMPLES[2][1]],
      ['a.png', 'image/png', SAMPLES[1][1]],
    ];
    for (const [originalname, mimetype, buffer] of cases) {
      expect(matchesFileContentPolicy({ originalname, mimetype, buffer }, PDF_WORD_IMAGE_MIME_TYPES)).toBe(true);
      expect(detectMimeByMagic(buffer)).toBe(mimetype);
    }
  });
});

describe('isInlineAttachmentMime（审计第 2 处 N9-1）', () => {
  it('只认 PDF 与四种图片；Word、Excel、压缩包、网页脚本、未知类型都不内联', () => {
    for (const m of ['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp']) expect(isInlineAttachmentMime(m)).toBe(true);
    for (const m of ['text/html', 'application/zip', 'application/octet-stream', DOCX_MIME, XLSX_MIME, 'image/svg+xml', '']) expect(isInlineAttachmentMime(m)).toBe(false);
  });
});
