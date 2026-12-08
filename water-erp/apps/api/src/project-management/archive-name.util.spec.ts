import {
  ARCHIVE_NAME_MAX_LENGTH, archiveDirCandidates, archiveFileCandidates, pmiAttachmentEntryName, safeDirSegment, safeFileName,
} from './archive-name.util';

describe('safeDirSegment（审计第 2 处 N5-1：归档目录名）', () => {
  it.each<[string, string]>([
    ['../../x', 'x'],
    ['办公家具采购', '办公家具采购'],
    ['cs ', 'cs'],
    ['2026年水表/阀门采购', '2026年水表阀门采购'],
    ['a\\..\\b', 'a..b'],
    ['a\nb', 'ab'],
    ['.hidden', 'hidden'],
  ])('%j → %j', (title, expected) => {
    expect(safeDirSegment(title, 'GB-1')).toBe(expected);
  });

  it.each(['..', '...', '   ', '/', '\\'])('%j 清洗后是空的 → 回退项目编号', (title) => {
    expect(safeDirSegment(title, 'GB-1')).toBe('GB-1');
  });

  it('项目编号也没有 → 未命名项目', () => {
    expect(safeDirSegment('..', '')).toBe('未命名项目');
  });

  it('回退到的项目编号同样清洗：编号里带分隔符、点、空白时不能原样成为目录名', () => {
    expect(safeDirSegment('..', '../GB-1 ')).toBe('GB-1');
    expect(safeDirSegment('..', '..')).toBe('未命名项目');
  });

  it('限长 120 字符', () => {
    expect(safeDirSegment('标'.repeat(300), 'GB-1')).toHaveLength(ARCHIVE_NAME_MAX_LENGTH);
  });
});

describe('safeFileName（审计第 2 处 N5-1、N15-1：归档文件名与归档包条目名）', () => {
  it.each<[string, string]>([
    ['a/../../b', 'b'],
    ['report.pdf', 'report.pdf'],
    ['../../main.js', 'main.js'],
    ['C:\\temp\\x.pdf', 'x.pdf'],
    ['report.pdf ', 'report.pdf'],
    ['.bashrc', 'bashrc'],
    ['a\x00b.pdf', 'ab.pdf'],
  ])('%j → %j', (name, expected) => {
    expect(safeFileName(name)).toBe(expected);
  });

  it.each(['', '..', 'a/../..', '/'])('%j 清洗后是空的 → attachment.bin', (name) => {
    expect(safeFileName(name)).toBe('attachment.bin');
  });

  it('限长 120 且保留扩展名', () => {
    const out = safeFileName(`${'文'.repeat(300)}.pdf`);
    expect(out).toHaveLength(ARCHIVE_NAME_MAX_LENGTH);
    expect(out.endsWith('.pdf')).toBe(true);
  });
});

describe('pmiAttachmentEntryName', () => {
  it('两位序号 + 清洗后的附件名：路径分隔符进不了归档包条目', () => {
    expect(pmiAttachmentEntryName(1, 'x/../../../../其他/元数据.json')).toBe('01_元数据.json');
    expect(pmiAttachmentEntryName(12, '采购文件.pdf')).toBe('12_采购文件.pdf');
  });
});

describe('读侧候选（存量归档目录仍要取得到件）', () => {
  it('目录名：清洗后的在前；原标题只有在落不出归档月份目录时才入选', () => {
    expect(archiveDirCandidates('../../x', 'GB-1')).toEqual(['x']);
    expect(archiveDirCandidates('办公家具采购', 'GB-1')).toEqual(['办公家具采购']);
    expect(archiveDirCandidates('cs ', 'GB-1')).toEqual(['cs', 'cs ']);
    expect(archiveDirCandidates('2026年水表/阀门采购', 'GB-1')).toEqual(['2026年水表阀门采购', '2026年水表/阀门采购']);
    expect(archiveDirCandidates('.hidden', 'GB-1')).toEqual(['hidden', '.hidden']);
    expect(archiveDirCandidates('a\\..\\b', 'GB-1')).toEqual(['a..b']);
    expect(archiveDirCandidates('a//b', 'GB-1')).toEqual(['ab']);
  });

  it('文件名：清洗后的在前；原名只有在是单个目录项时才入选', () => {
    expect(archiveFileCandidates('report.pdf')).toEqual(['report.pdf']);
    expect(archiveFileCandidates('report.pdf ')).toEqual(['report.pdf', 'report.pdf ']);
    expect(archiveFileCandidates('a/../../b')).toEqual(['b']);
    expect(archiveFileCandidates('..')).toEqual(['attachment.bin']);
  });
});
